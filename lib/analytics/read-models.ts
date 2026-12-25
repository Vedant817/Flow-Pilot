import type { Db } from 'mongodb';
import { ROLLUP_COLLECTION, ROLLUP_VERSION } from './rollup';

/**
 * Materialized read models for the expensive reports. Product/deadstock/
 * price-adjustment reads aggregate the daily rollup (maintained by the
 * outbox) plus a server-side coverage aggregation over orders, instead of
 * transferring up to 100k order documents into the app process. Every report
 * carries explicit completeness: rollup freshness and a units/booked-minor
 * reconciliation against the orders window.
 */

const MAX_SAFE = 9_007_199_254_740_991;

function safeNonNegativeInteger(field: string): Record<string, unknown> {
  return {
    $cond: [
      { $isNumber: field },
      {
        $and: [
          { $gte: [field, 0] },
          { $lte: [field, MAX_SAFE] },
          { $eq: [{ $trunc: field }, field] },
        ],
      },
      false,
    ],
  };
}

const bookedVerified: Record<string, unknown> = {
  $and: [
    { $eq: [{ $type: '$pricing' }, 'object'] },
    { $in: [{ $ifNull: ['$pricing.currency', null] }, [null, 'INR']] },
    safeNonNegativeInteger('$pricing.finalMinor'),
  ],
};

const lineVerified: Record<string, unknown> = safeNonNegativeInteger('$products.lineValueMinor');

export interface ReadModelCompleteness {
  complete: boolean;
  source: 'daily_sales_rollup+orders_coverage_aggregation';
  sourceVersion: number;
  generatedFromOrders: number;
  rollupUpdatedAt: string | null;
  stale: boolean;
  /** True when the rollup read was restricted to a product subset (deadstock/priceAdj). */
  scoped: boolean;
  reconciliation: {
    rollupUnits: number;
    orderLineUnits: number;
    rollupBookedMinor: number;
    orderBookedMinor: number;
    matched: boolean;
  };
}

export interface ProductSalesRow {
  units: number;
  bookedMinor: number;
  orders: number;
  lastDate: string | null;
}

export interface ProductAnalyticsReadModel {
  byProduct: Map<string, ProductSalesRow>;
  byDate: Map<string, { units: number; bookedMinor: number }>;
  coverage: {
    orders: number;
    verifiedOrders: number;
    unverifiedOrders: number;
    canceledOrders: number;
    unverifiedLines: number;
  };
  completeness: ReadModelCompleteness;
}

interface CoverageFacet {
  orders: number;
  verifiedOrders: number;
  canceledOrders: number;
  lineUnits: number;
  lineBookedMinor: number;
  unverifiedLines: number;
}

const STALE_AFTER_MS = 6 * 60 * 60_000;

async function coverageAggregation(db: Db, orgId: string, since: string): Promise<CoverageFacet> {
  const [faceted] = await db.collection('orders').aggregate<{
    counts: Array<{ orders: number; verifiedOrders: number; canceledOrders: number }>;
    lines: Array<{ units: number; bookedMinor: number; unverifiedLines: number }>;
  }>([
    { $match: { orgId, date: { $gte: since } } },
    {
      $facet: {
        counts: [{
          $group: {
            _id: null,
            orders: { $sum: 1 },
            verifiedOrders: {
              $sum: {
                $cond: [{ $and: [{ $ne: ['$status', 'canceled'] }, bookedVerified] }, 1, 0],
              },
            },
            canceledOrders: { $sum: { $cond: [{ $eq: ['$status', 'canceled'] }, 1, 0] } },
          },
        }],
        lines: [
          { $match: { status: { $ne: 'canceled' } } },
          { $unwind: '$products' },
          {
            $group: {
              _id: null,
              units: { $sum: { $ifNull: ['$products.quantity', 0] } },
              bookedMinor: {
                $sum: { $cond: [lineVerified, '$products.lineValueMinor', 0] },
              },
              unverifiedLines: { $sum: { $cond: [lineVerified, 0, 1] } },
            },
          },
        ],
      },
    },
  ], { allowDiskUse: true }).toArray();
  const counts = faceted?.counts?.[0] ?? { orders: 0, verifiedOrders: 0, canceledOrders: 0 };
  const lines = faceted?.lines?.[0] ?? { units: 0, bookedMinor: 0, unverifiedLines: 0 };
  return {
    orders: counts.orders,
    verifiedOrders: counts.verifiedOrders,
    canceledOrders: counts.canceledOrders,
    lineUnits: lines.units,
    lineBookedMinor: lines.bookedMinor,
    unverifiedLines: lines.unverifiedLines,
  };
}

function assessCompleteness(args: {
  coverage: CoverageFacet;
  rollupUnits: number;
  rollupBookedMinor: number;
  maxUpdatedAt: Date | string | null;
  now: Date;
  scoped?: boolean;
}): ReadModelCompleteness {
  const updatedAt = args.maxUpdatedAt ? new Date(args.maxUpdatedAt) : null;
  const stale = !updatedAt || Number.isNaN(updatedAt.getTime()) ||
    args.now.getTime() - updatedAt.getTime() > STALE_AFTER_MS;
  const matched = args.rollupUnits === args.coverage.lineUnits &&
    args.rollupBookedMinor === args.coverage.lineBookedMinor;
  return {
    complete: (args.scoped === true || matched) && !stale,
    scoped: args.scoped === true,
    source: 'daily_sales_rollup+orders_coverage_aggregation',
    sourceVersion: ROLLUP_VERSION,
    generatedFromOrders: args.coverage.orders,
    rollupUpdatedAt: updatedAt && !Number.isNaN(updatedAt.getTime()) ? updatedAt.toISOString() : null,
    stale,
    reconciliation: {
      rollupUnits: args.rollupUnits,
      orderLineUnits: args.coverage.lineUnits,
      rollupBookedMinor: args.rollupBookedMinor,
      orderBookedMinor: args.coverage.lineBookedMinor,
      matched,
    },
  };
}

export async function getProductAnalyticsReadModel(
  db: Db,
  orgId: string,
  opts: { since: string; now?: Date },
): Promise<ProductAnalyticsReadModel> {
  const now = opts.now ?? new Date();
  const [faceted, coverage] = await Promise.all([
    db.collection(ROLLUP_COLLECTION).aggregate<{
      byProduct: Array<{ _id: string; units: number; bookedMinor: number; orders: number; lastDate: string }>;
      byDate: Array<{ _id: string; units: number; bookedMinor: number }>;
      freshness: Array<{ maxUpdatedAt: Date | string | null; docs: number }>;
    }>([
      { $match: { orgId, date: { $gte: opts.since } } },
      {
        $facet: {
          byProduct: [{
            $group: {
              _id: '$product',
              units: { $sum: '$units' },
              bookedMinor: { $sum: { $ifNull: ['$bookedMinor', 0] } },
              orders: { $sum: '$orders' },
              lastDate: { $max: '$date' },
            },
          }],
          byDate: [{
            $group: {
              _id: '$date',
              units: { $sum: '$units' },
              bookedMinor: { $sum: { $ifNull: ['$bookedMinor', 0] } },
            },
          }, { $sort: { _id: 1 } }],
          freshness: [{
            $group: {
              _id: null,
              maxUpdatedAt: { $max: '$updatedAt' },
              docs: { $sum: 1 },
            },
          }],
        },
      },
    ], { allowDiskUse: true }).toArray().then((rows) => rows[0]),
    coverageAggregation(db, orgId, opts.since),
  ]);

  const byProduct = new Map<string, ProductSalesRow>(
    (faceted?.byProduct ?? []).map((row) => [row._id, {
      units: row.units,
      bookedMinor: row.bookedMinor,
      orders: row.orders,
      lastDate: row.lastDate,
    }]),
  );
  const byDate = new Map<string, { units: number; bookedMinor: number }>(
    (faceted?.byDate ?? []).map((row) => [row._id, { units: row.units, bookedMinor: row.bookedMinor }]),
  );
  const rollupUnits = [...byDate.values()].reduce((sum, row) => sum + row.units, 0);
  const rollupBookedMinor = [...byDate.values()].reduce((sum, row) => sum + row.bookedMinor, 0);

  return {
    byProduct,
    byDate,
    coverage: {
      orders: coverage.orders,
      verifiedOrders: coverage.verifiedOrders,
      unverifiedOrders: coverage.orders - coverage.verifiedOrders - coverage.canceledOrders,
      canceledOrders: coverage.canceledOrders,
      unverifiedLines: coverage.unverifiedLines,
    },
    completeness: assessCompleteness({
      coverage,
      rollupUnits,
      rollupBookedMinor,
      maxUpdatedAt: faceted?.freshness?.[0]?.maxUpdatedAt ?? null,
      now,
    }),
  };
}

export interface DeadstockSalesRow {
  totalSold: number;
  orderOccurrences: number;
  lastSaleDate: string | null;
  salesHistory: Array<{ date: string; quantity: number }>;
}

export async function getDeadstockSalesReadModel(
  db: Db,
  orgId: string,
  opts: { since: string; productNames: string[]; now?: Date },
): Promise<{ byProduct: Map<string, DeadstockSalesRow>; completeness: ReadModelCompleteness }> {
  const now = opts.now ?? new Date();
  const match: Record<string, unknown> = { orgId, date: { $gte: opts.since } };
  if (opts.productNames.length) match.product = { $in: opts.productNames };
  const [faceted, coverage] = await Promise.all([
    db.collection(ROLLUP_COLLECTION).aggregate<{
      byProduct: Array<{ _id: string; units: number; bookedMinor: number; orders: number; lastDate: string }>;
      series: Array<{ _id: { product: string; date: string }; quantity: number }>;
      freshness: Array<{ maxUpdatedAt: Date | string | null }>;
    }>([
      { $match: match },
      {
        $facet: {
          byProduct: [{
            $group: {
              _id: '$product',
              units: { $sum: '$units' },
              bookedMinor: { $sum: { $ifNull: ['$bookedMinor', 0] } },
              orders: { $sum: '$orders' },
              lastDate: { $max: '$date' },
            },
          }],
          series: [
            { $group: { _id: { product: '$product', date: '$date' }, quantity: { $sum: '$units' } } },
            { $sort: { '_id.product': 1, '_id.date': 1 } },
            { $limit: 500_000 },
          ],
          freshness: [{ $group: { _id: null, maxUpdatedAt: { $max: '$updatedAt' } } }],
        },
      },
    ], { allowDiskUse: true }).toArray().then((rows) => rows[0]),
    coverageAggregation(db, orgId, opts.since),
  ]);

  const byProduct = new Map<string, DeadstockSalesRow>();
  for (const row of faceted?.byProduct ?? []) {
    byProduct.set(row._id, { totalSold: row.units, orderOccurrences: row.orders, lastSaleDate: row.lastDate, salesHistory: [] });
  }
  for (const row of faceted?.series ?? []) {
    const entry = byProduct.get(row._id.product);
    if (entry) entry.salesHistory.push({ date: row._id.date, quantity: row.quantity });
  }
  const rollupUnits = (faceted?.byProduct ?? []).reduce((sum, row) => sum + row.units, 0);
  const rollupBookedMinor = (faceted?.byProduct ?? []).reduce((sum, row) => sum + row.bookedMinor, 0);
  return {
    byProduct,
    completeness: assessCompleteness({
      coverage,
      rollupUnits,
      rollupBookedMinor,
      maxUpdatedAt: faceted?.freshness?.[0]?.maxUpdatedAt ?? null,
      now,
      scoped: true,
    }),
  };
}
