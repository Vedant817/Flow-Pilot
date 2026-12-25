import { createHash } from 'crypto';
import { ObjectId, type Document } from 'mongodb';
import { phoneKey, searchKey } from '@/lib/search/prefix';
import { parseBusinessDateTime } from '@/lib/orders/time';
import {
  REBUILT_MIGRATION_COLLECTIONS,
  TENANT_COLLECTIONS,
  sourceWorkspaceFilter,
} from '@/lib/migrations/workspace';

export { TENANT_COLLECTIONS };

export type MigrationKind = 'workspace-move' | 'sku-backfill';
export type MigrationStatus =
  | 'planned' | 'running' | 'paused' | 'failed' | 'exception' | 'completed' | 'rolled-back';

export interface MigrationException {
  collection?: string;
  documentId?: string;
  reason: string;
}

export interface MigrationRun {
  _id: string;
  kind: MigrationKind;
  sourceOrgId?: string;
  targetOrgId?: string;
  sourceVersion: string;
  targetVersion: string;
  status: MigrationStatus;
  plan?: {
    counts: Record<string, number>;
    total: number;
    hash: string;
    blockers: string[];
    collisions: string[];
  };
  checkpoint?: {
    collectionIndex: number;
    lastId: string | null;
    processed: Record<string, number>;
  };
  exceptions: MigrationException[];
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
}

interface Cursor<T> {
  sort(spec: Record<string, number>): { limit(n: number): { toArray(): Promise<T[]> } };
  toArray(): Promise<T[]>;
}

export interface MigrationCollection {
  findOne(filter: Record<string, unknown>): Promise<Document | null>;
  find(filter: Record<string, unknown>): Cursor<Document>;
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>, options?: { upsert?: boolean }): Promise<unknown>;
  updateMany(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<{ modifiedCount: number }>;
  deleteMany(filter: Record<string, unknown>): Promise<{ deletedCount: number }>;
  insertOne(doc: Record<string, unknown>): Promise<{ insertedId: unknown }>;
}

export interface MigrationDb {
  collection(name: string): MigrationCollection;
}

const RUNS = 'migration_runs';

function hashPlan(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export async function createMigrationRun(
  db: MigrationDb,
  spec: {
    kind: MigrationKind;
    sourceOrgId?: string;
    targetOrgId?: string;
    sourceVersion: string;
    targetVersion: string;
    now?: Date;
  },
): Promise<string> {
  const now = spec.now ?? new Date();
  const doc: Record<string, unknown> = {
    kind: spec.kind,
    sourceOrgId: spec.sourceOrgId,
    targetOrgId: spec.targetOrgId,
    sourceVersion: spec.sourceVersion,
    targetVersion: spec.targetVersion,
    status: 'planned',
    checkpoint: { collectionIndex: 0, lastId: null, processed: {} },
    exceptions: [],
    createdAt: now,
    updatedAt: now,
  };
  const result = await db.collection(RUNS).insertOne(doc);
  return String(result.insertedId);
}

async function loadRun(db: MigrationDb, runId: string): Promise<Document> {
  const run = await db.collection(RUNS).findOne({ _id: runId });
  if (!run) throw new Error(`Migration run ${runId} not found`);
  return run;
}

async function patchRun(
  db: MigrationDb,
  runId: string,
  patch: Record<string, unknown>,
  now = new Date(),
): Promise<void> {
  await db.collection(RUNS).updateOne({ _id: runId }, { $set: { ...patch, updatedAt: now } });
}

/**
 * Dry-run plan for a workspace move. Writes only the run document: repeated
 * calls over unchanged data produce the same plan hash and never mutate
 * tenant documents, so a failed rehearsal cannot partially move a tenant.
 */
export async function planWorkspaceMove(
  db: MigrationDb,
  runId: string,
): Promise<NonNullable<MigrationRun['plan']>> {
  const run = await loadRun(db, runId);
  if (run.kind !== 'workspace-move') throw new Error('Run is not a workspace move');
  const targetOrgId = String(run.targetOrgId ?? '');
  const sourceOrgId = run.sourceOrgId ? String(run.sourceOrgId) : undefined;
  const filter = sourceWorkspaceFilter(sourceOrgId);

  const blockers: string[] = [];
  if (await db.collection('integration_credentials').findOne(filter)) {
    blockers.push('Encrypted integration credentials must be reconnected per workspace, never relabeled');
  }
  if (await db.collection('outbox_events').findOne({ ...filter, status: { $ne: 'completed' } })) {
    blockers.push('Unfinished outbox events must be drained and reconciled first');
  }

  const counts: Record<string, number> = {};
  const collisions: string[] = [];
  let total = 0;
  for (const name of TENANT_COLLECTIONS) {
    counts[name] = await db.collection(name).countDocuments(filter);
    total += counts[name];
    if (await db.collection(name).findOne({ orgId: targetOrgId })) collisions.push(name);
  }
  if (total > 0 && collisions.length > 0) {
    blockers.push(`Target workspace is not empty (${collisions.join(', ')})`);
  }

  const plan = {
    counts,
    total,
    hash: hashPlan({ sourceOrgId: sourceOrgId ?? null, targetOrgId, counts, blockers, collisions }),
    blockers,
    collisions,
  };
  await patchRun(db, runId, { plan });
  return plan;
}

/**
 * Staged, resumable workspace move. Each batch stamps moved documents with
 * the run id (removed on completion) so a failed run can be rolled back
 * precisely. Derived collections whose ids embed workspace identity are
 * deleted from the source and rebuilt under the target instead of relabeled.
 */
export async function runStagedWorkspaceMove(
  db: MigrationDb,
  runId: string,
  options?: { batchSize?: number; now?: Date },
): Promise<{ processed: number; status: MigrationStatus }> {
  const now = options?.now ?? new Date();
  const batchSize = Math.max(1, Math.min(5000, options?.batchSize ?? 500));
  const run = await loadRun(db, runId);
  if (run.kind !== 'workspace-move') throw new Error('Run is not a workspace move');
  if (run.status === 'completed') return { processed: 0, status: 'completed' };

  const targetOrgId = String(run.targetOrgId ?? '');
  const sourceOrgId = run.sourceOrgId ? String(run.sourceOrgId) : undefined;
  if (!targetOrgId || targetOrgId === sourceOrgId || targetOrgId === 'global' || sourceOrgId === 'global') {
    throw new Error('Migration requires different source and target workspaces');
  }
  const filter = sourceWorkspaceFilter(sourceOrgId);
  const checkpoint = {
    collectionIndex: Number(run.checkpoint?.collectionIndex ?? 0),
    lastId: (run.checkpoint?.lastId ?? null) as string | null,
    processed: { ...(run.checkpoint?.processed ?? {}) } as Record<string, number>,
  };

  if (await db.collection('integration_credentials').findOne(filter)) {
    await patchRun(db, runId, { status: 'exception' }, now);
    throw new Error('Encrypted integration credentials cannot be relabeled to another workspace');
  }

  await patchRun(db, runId, { status: 'running' }, now);
  try {
    for (let index = checkpoint.collectionIndex; index < TENANT_COLLECTIONS.length; index++) {
      const name = TENANT_COLLECTIONS[index];
      const collection = db.collection(name);
      checkpoint.collectionIndex = index;
      checkpoint.lastId = index === checkpoint.collectionIndex ? checkpoint.lastId : null;
      for (;;) {
        const batchFilter: Record<string, unknown> = { ...filter };
        if (checkpoint.lastId) batchFilter._id = { $gt: toObjectId(checkpoint.lastId) };
        const batch = await collection.find(batchFilter).sort({ _id: 1 }).limit(batchSize).toArray();
        if (batch.length === 0) break;

        const ids = batch.map((doc) => doc._id);
        const collision = await db.collection(name).findOne({
          orgId: targetOrgId,
          _id: { $in: ids },
        });
        if (collision) {
          throw new Error(`Target collision in ${name} at ${String(collision._id)}; migration paused for reconciliation`);
        }

        if (REBUILT_MIGRATION_COLLECTIONS.has(name)) {
          await collection.deleteMany({ _id: { $in: ids } });
        } else {
          await collection.updateMany(
            { _id: { $in: ids } },
            { $set: { orgId: targetOrgId, migrationRunId: runId } },
          );
        }
        checkpoint.processed[name] = (checkpoint.processed[name] ?? 0) + batch.length;
        checkpoint.lastId = String(batch[batch.length - 1]._id);
        await patchRun(db, runId, { checkpoint }, now);

        if (batch.length < batchSize) break;
      }
      checkpoint.lastId = null;
      checkpoint.collectionIndex = index + 1;
      await patchRun(db, runId, { checkpoint }, now);
    }

    const remaining = sourceWorkspaceFilter(sourceOrgId);
    for (const name of TENANT_COLLECTIONS) {
      if (await db.collection(name).countDocuments(remaining)) {
        throw new Error(`Ownership verification failed for ${name}`);
      }
    }

    for (const name of TENANT_COLLECTIONS) {
      if (REBUILT_MIGRATION_COLLECTIONS.has(name)) continue;
      await db.collection(name).updateMany(
        { orgId: targetOrgId, migrationRunId: runId },
        { $unset: { migrationRunId: '' } },
      );
    }
    await patchRun(db, runId, { status: 'completed', completedAt: now, checkpoint }, now);
    return {
      processed: Object.values(checkpoint.processed).reduce((a, b) => a + b, 0),
      status: 'completed',
    };
  } catch (error) {
    await patchRun(db, runId, {
      status: 'failed',
      checkpoint,
      exceptions: [
        ...(run.exceptions ?? []),
        { reason: error instanceof Error ? error.message.slice(0, 500) : 'Migration failed', collection: TENANT_COLLECTIONS[checkpoint.collectionIndex] },
      ],
    }, now);
    throw error;
  }
}

/** Move every document stamped by a staged run back to the source workspace. */
export async function rollbackStagedWorkspaceMove(
  db: MigrationDb,
  runId: string,
): Promise<{ restored: number }> {
  const run = await loadRun(db, runId);
  if (run.kind !== 'workspace-move') throw new Error('Run is not a workspace move');
  const sourceOrgId = run.sourceOrgId ? String(run.sourceOrgId) : undefined;
  const targetOrgId = String(run.targetOrgId ?? '');
  let restored = 0;
  for (const name of TENANT_COLLECTIONS) {
    if (REBUILT_MIGRATION_COLLECTIONS.has(name)) continue;
    const result = await db.collection(name).updateMany(
      { orgId: targetOrgId, migrationRunId: runId },
      { $set: { orgId: sourceOrgId }, $unset: { migrationRunId: '' } },
    );
    restored += result.modifiedCount;
  }
  await patchRun(db, runId, { status: 'rolled-back' });
  return { restored };
}

function toObjectId(value: string): ObjectId {
  return ObjectId.isValid(value) ? new ObjectId(value) : (value as never);
}

export interface SkuBackfillResult {
  matched: number;
  exceptions: MigrationException[];
}

/**
 * Backfill canonical product ids on legacy order lines by exact, unique,
 * tenant-scoped name match only. Ambiguous or missing matches become
 * exceptions; prices and instants are never recreated or rewritten.
 */
export async function backfillCanonicalSkuIds(
  db: MigrationDb,
  orgId: string,
): Promise<SkuBackfillResult> {
  const inventory = await db.collection('inventory').find({ orgId }).toArray();
  const byNameKey = new Map<string, string[]>();
  for (const doc of inventory) {
    const key = String(doc.nameKey ?? String(doc.name ?? '').toLowerCase().trim());
    if (!key) continue;
    const list = byNameKey.get(key) ?? [];
    list.push(String(doc._id));
    byNameKey.set(key, list);
  }

  const orders = await db.collection('orders').find({ orgId }).toArray();
  const exceptions: MigrationException[] = [];
  let matched = 0;

  for (const order of orders) {
    const orderId = String(order._id);
    if (typeof order.date === 'string' && typeof order.time === 'string') {
      try {
        parseBusinessDateTime(order.date, order.time);
      } catch {
        exceptions.push({ collection: 'orders', documentId: orderId, reason: 'Invalid Asia/Kolkata business date/time; left untouched for finance review' });
      }
    }
    const products = Array.isArray(order.products) ? order.products : [];
    for (let index = 0; index < products.length; index++) {
      const product = products[index];
      if (product?.productId) continue;
      const key = String(product?.name ?? '').toLowerCase().trim().replace(/\s+/g, ' ');
      const candidates = byNameKey.get(key) ?? [];
      if (candidates.length === 1) {
        await db.collection('orders').updateOne(
          { _id: order._id, orgId },
          { $set: { [`products.${index}.productId`]: candidates[0] } },
        );
        matched += 1;
      } else {
        exceptions.push({
          collection: 'orders',
          documentId: orderId,
          reason: candidates.length > 1
            ? `Ambiguous product name "${product?.name}" matches ${candidates.length} catalog items`
            : `No catalog item named "${product?.name}" in this workspace`,
        });
      }
    }
  }
  return { matched, exceptions };
}

/**
 * Backfill normalized prefix-search keys on orders and inventory in _id
 * batches. Idempotent: only fields whose stored value differs from the
 * computed key are written. Run by the deployment script
 * (`scripts/apply-indexes.ts`) after creating the search indexes.
 */
export async function backfillSearchKeys(
  db: MigrationDb,
  opts: { batchSize?: number } = {},
): Promise<{
  orders: { scanned: number; updated: number };
  inventory: { scanned: number; updated: number };
}> {
  const batchSize = Math.max(50, Math.min(2000, Math.floor(opts.batchSize ?? 500) || 500));

  async function backfillCollection(
    name: string,
    compute: (doc: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<{ scanned: number; updated: number }> {
    let scanned = 0;
    let updated = 0;
    let lastId: unknown = null;
    for (;;) {
      const filter = lastId === null ? {} : { _id: { $gt: lastId } };
      const docs = await db.collection(name).find(filter).sort({ _id: 1 }).limit(batchSize).toArray();
      if (!docs.length) break;
      for (const doc of docs) {
        scanned += 1;
        const changes = compute(doc);
        if (Object.keys(changes).length) {
          await db.collection(name).updateOne({ _id: doc._id }, { $set: changes });
          updated += 1;
        }
      }
      lastId = docs[docs.length - 1]._id;
      if (docs.length < batchSize) break;
    }
    return { scanned, updated };
  }

  const orders = await backfillCollection('orders', (doc) => {
    const changes: Record<string, unknown> = {};
    const nameKey = searchKey(doc.name) || undefined;
    if (nameKey !== undefined && doc.nameKey !== nameKey) changes.nameKey = nameKey;
    const phone = phoneKey(doc.phone) || undefined;
    if (phone !== undefined && doc.phoneKey !== phone) changes.phoneKey = phone;
    if (!doc.emailNormalized && typeof doc.email === 'string' && doc.email) {
      changes.emailNormalized = doc.email.toLowerCase().trim();
    }
    return changes;
  });
  const inventory = await backfillCollection('inventory', (doc) => {
    const changes: Record<string, unknown> = {};
    const nameKey = searchKey(doc.name) || undefined;
    if (nameKey !== undefined && doc.nameKey !== nameKey) changes.nameKey = nameKey;
    const categoryKey = searchKey(doc.category) || undefined;
    if (categoryKey !== undefined && doc.categoryKey !== categoryKey) changes.categoryKey = categoryKey;
    const warehouseKey = searchKey(doc.warehouse_location) || undefined;
    if (warehouseKey !== undefined && doc.warehouseKey !== warehouseKey) changes.warehouseKey = warehouseKey;
    return changes;
  });
  return { orders, inventory };
}
