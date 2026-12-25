import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { dbConnect } from '@/lib/mongodb';
import { acquireLock, releaseLock } from '@/lib/distributed-lock';
import type { ClientSession } from 'mongodb';

/**
 * Daily sales rollup engine.
 *
 * Raw orders are written once and mutated rarely; every analytics consumer
 * needs day×product aggregates. Instead of scanning millions of order docs
 * per request (O(orders)), we maintain a compact pre-aggregated collection
 * (O(distinct days × products)) updated incrementally on order mutations
 * and rebuilt via server-side aggregation when backfilling.
 */

export interface RollupDoc {
  _id: string;
  orgId: string;
  date: string; // YYYY-MM-DD
  product: string;
  units: number;
  orders: number;
  /** Verified booked line snapshots only (minor units); see lib/analytics/money.ts. */
  bookedMinor?: number;
  updatedAt?: Date;
}

export const ROLLUP_VERSION = 2;

export interface SeriesPoint extends RollupDoc {
  _id: string;
}

export const ROLLUP_COLLECTION = 'daily_sales_rollup';
const PROJECTION_RECEIPTS_COLLECTION = 'projection_receipts';

function docId(orgId: string, date: string, product: string): string {
  return `${orgId}|${date}|${product}`;
}

interface ProductLine {
  name: string;
  quantity: number;
  lineValueMinor?: number;
}

function verifiedLineBookedMinor(line: ProductLine): number {
  const value = line.lineValueMinor;
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}

/** Incrementally apply one order's lines (+1) or its removal (−1). */
export async function applyOrderDelta(
  orgId: string,
  date: string,
  products: ProductLine[],
  sign: 1 | -1,
  session?: ClientSession
): Promise<void> {
  if (!products?.length) return;
  const conn = await dbConnect();
  const col = conn.connection.db!.collection<RollupDoc>(ROLLUP_COLLECTION);

  const ops = products.map((p) => ({
    updateOne: {
      filter: { _id: docId(orgId, date, p.name) },
      update: {
        $inc: { units: sign * p.quantity, orders: sign, bookedMinor: sign * verifiedLineBookedMinor(p) },
        $setOnInsert: { orgId, date, product: p.name },
        $set: { updatedAt: new Date() },
      },
      upsert: true,
    },
  }));

  await col.bulkWrite(ops, { ordered: false, session });
}

/**
 * Applies an outbox event exactly once. The receipt and rollup mutation share
 * one MongoDB transaction, so a worker crash cannot double-count an order.
 */
export async function applyOrderDeltaOnce(
  eventId: string,
  orgId: string,
  date: string,
  products: ProductLine[],
  sign: 1 | -1
): Promise<boolean> {
  if (!products?.length) return false;
  const conn = await dbConnect();
  const db = conn.connection.db!;
  // Never mutate rollups while a coordinated rebuild holds the workspace
  // lock: the rebuild would overwrite this delta. The outbox retries later.
  const rebuildLock = await db.collection('distributed_locks').findOne({
    _id: `rollup-rebuild:${orgId}` as never,
    expiresAt: { $gt: new Date() } as never,
  });
  if (rebuildLock) {
    throw new Error('Rollup rebuild in progress; retry shortly');
  }
  const session = await mongoose.startSession();
  let applied = false;

  try {
    await session.withTransaction(async () => {
      await db.collection(PROJECTION_RECEIPTS_COLLECTION).insertOne(
        {
          _id: `daily-sales:${eventId}`,
          orgId,
          consumer: 'daily-sales',
          eventId,
          createdAt: new Date(),
        } as never,
        { session }
      );

      const ops = products.map((product) => ({
        updateOne: {
          filter: { _id: docId(orgId, date, product.name) },
          update: {
            $inc: {
              units: sign * product.quantity,
              orders: sign,
              bookedMinor: sign * verifiedLineBookedMinor(product),
            },
            $setOnInsert: {
              orgId,
              date,
              product: product.name,
            },
            $set: { updatedAt: new Date() },
          },
          upsert: true,
        },
      }));
      await db
        .collection<RollupDoc>(ROLLUP_COLLECTION)
        .bulkWrite(ops, { ordered: false, session });
      applied = true;
    });
  } catch (error: unknown) {
    if ((error as { code?: number })?.code !== 11000) throw error;
    const receipt = await db.collection(PROJECTION_RECEIPTS_COLLECTION).findOne({
      _id: `daily-sales:${eventId}`,
      orgId,
    } as never);
    if (!receipt) throw error;
    applied = false;
  } finally {
    await session.endSession();
  }

  return applied;
}

/**
 * Full rebuild using a server-side aggregation + $merge.
 * Runs entirely inside MongoDB — no document ever crosses the wire,
 * so this is safe at any data volume. Idempotent.
 */
export async function backfillRollups(orgId: string): Promise<number> {
  const conn = await dbConnect();
  const db = conn.connection.db!;
  const lockKey = `rollup-rebuild:${orgId}`;
  const owner = randomUUID();
  const acquired = await acquireLock(lockKey, 300_000, owner);
  if (!acquired) {
    throw new Error('Rollup rebuild already running for this workspace');
  }

  try {
    await db.command({
      collMod: ROLLUP_COLLECTION,
    }).catch(() => undefined);

    const groupStage = {
      $group: {
        _id: { $concat: [orgId, '|', '$date', '|', '$products.name'] },
        orgId: { $first: '$orgId' },
        date: { $first: '$date' },
        product: { $first: '$products.name' },
        units: { $sum: '$products.quantity' },
        orders: { $sum: 1 },
        bookedMinor: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $isNumber: '$products.lineValueMinor' },
                  { $gte: ['$products.lineValueMinor', 0] },
                  { $eq: [{ $trunc: '$products.lineValueMinor' }, '$products.lineValueMinor'] },
                ],
              },
              '$products.lineValueMinor',
              0,
            ],
          },
        },
      },
    };

    const expected = await db
      .collection('orders')
      .aggregate<{ _id: string }>([
        { $match: { orgId, status: { $ne: 'canceled' } } },
        { $unwind: '$products' },
        groupStage,
      ])
      .toArray();
    const expectedIds = new Set(expected.map((row) => String(row._id)));

    await db
      .collection('orders')
      .aggregate<{ count: number }>([
        { $match: { orgId, status: { $ne: 'canceled' } } },
        { $unwind: '$products' },
        groupStage,
        {
          $merge: {
            into: ROLLUP_COLLECTION,
            whenMatched: [
              { $set: { units: '$$new.units', orders: '$$new.orders', bookedMinor: '$$new.bookedMinor' } },
            ],
            whenNotMatched: 'insert',
          },
        },
      ])
      .toArray();

    await db.collection<RollupDoc>(ROLLUP_COLLECTION)
      .updateMany({ orgId }, { $set: { updatedAt: new Date() } });

    // $merge cannot remove rows whose source orders vanished. Delete stale
    // target-only rows so a rebuild never retains phantom sales.
    const stale: string[] = [];
    const existing = await db
      .collection<RollupDoc>(ROLLUP_COLLECTION)
      .find({ orgId })
      .project({ _id: 1 })
      .toArray();
    for (const row of existing) {
      if (!expectedIds.has(String(row._id))) stale.push(String(row._id));
    }
    for (let index = 0; index < stale.length; index += 1000) {
      await db.collection<RollupDoc>(ROLLUP_COLLECTION)
        .deleteMany({ orgId, _id: { $in: stale.slice(index, index + 1000) } });
    }

    return await db.collection(ROLLUP_COLLECTION).countDocuments({ orgId });
  } finally {
    await releaseLock(lockKey, owner);
  }
}

function ensureRollupIndexes(): Promise<unknown> {
  return dbConnect().then((conn) =>
    Promise.all([
      conn.connection.db!
        .collection(ROLLUP_COLLECTION)
        .createIndex({ orgId: 1, date: -1 })
        .catch(() => undefined),
      conn.connection.db!
        .collection(ROLLUP_COLLECTION)
        .createIndex({ orgId: 1, product: 1, date: -1 })
        .catch(() => undefined),
    ])
  );
}

declare global {
  var __flowpilotRollupIdx: Promise<unknown> | undefined;
}

/** Reads the daily series window (all products) ordered by date ascending. */
export async function getDailySeries(orgId: string, days: number): Promise<SeriesPoint[]> {
  if (!global.__flowpilotRollupIdx) global.__flowpilotRollupIdx = ensureRollupIndexes();
  await global.__flowpilotRollupIdx;

  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const conn = await dbConnect();
  // Cap at ~500k docs to protect memory on huge catalogs; typical catalogs (4k SKUs * 90d = 360k) fit safely.
  const safeLimit = Math.min(500_000, Math.max(10_000, days * 5000));
  return conn.connection.db!
    .collection<SeriesPoint>(ROLLUP_COLLECTION)
    .find({ orgId, date: { $gte: since } }, { sort: { date: 1 } })
    .limit(safeLimit)
    .toArray();
}

/** Dense per-product daily units array (zero-filled) for time-series models. */
export async function getProductSeries(
  orgId: string,
  product: string,
  days: number
): Promise<{ dates: string[]; units: number[] }> {
  const since = new Date(Date.now() - days * 86_400_000);
  const conn = await dbConnect();
  const rows = await conn.connection.db!
    .collection<RollupDoc>(ROLLUP_COLLECTION)
    .find({ orgId, product, date: { $gte: since.toISOString().slice(0, 10) } })
    .toArray();

  const map = new Map(rows.map((r) => [r.date, r.units]));
  const dates: string[] = [];
  const units: number[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    dates.push(d);
    units.push(map.get(d) ?? 0);
  }
  return { dates, units };
}
