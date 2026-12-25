import { randomUUID } from 'node:crypto';
import { withSpan, logError, logEvent } from '@/lib/observability/telemetry';
import { AdapterConfigurationError, assertAdapterScopes, requiredScope } from './credentials';
import type { AdapterProvider } from './provider';
import { AdapterProviderError } from './provider';

export type AdapterJobStatus = 'queued' | 'processing' | 'completed' | 'failed' | 'dead';

export interface AdapterSyncJob {
  _id?: string;
  orgId: string;
  providerId: string;
  direction: 'outbound' | 'inbound';
  objectType: string;
  externalId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  status: AdapterJobStatus;
  attempts: number;
  maxAttempts: number;
  availableAt: Date;
  leaseOwner?: string;
  lockedUntil?: Date;
  checkpoint?: Record<string, unknown>;
  providerCursor?: string;
  resultExternalId?: string;
  lastErrorClass?: string;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
}

interface JobCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  find(filter: Record<string, unknown>): { toArray(): Promise<Array<Record<string, unknown>>> };
  countDocuments(filter: Record<string, unknown>): Promise<number>;
}

export interface AdapterJobDb {
  collection(name: string): JobCollection;
}

const LEASE_MS = 120_000;
const DEFAULT_MAX_ATTEMPTS = 5;

function jobs(db: AdapterJobDb): JobCollection {
  return db.collection('adapter_sync_jobs');
}

export function adapterRetryDelayMs(attempts: number, retryAfterMs?: number): number {
  const backoff = Math.min(15 * 60_000, 1000 * 2 ** Math.min(Math.max(0, attempts), 8));
  return Math.max(backoff, retryAfterMs ?? 0);
}

export async function enqueueAdapterJob(
  db: AdapterJobDb,
  args: {
    orgId: string;
    providerId: string;
    direction?: 'outbound' | 'inbound';
    objectType: string;
    externalId: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
    maxAttempts?: number;
    now?: Date;
  },
): Promise<{ job: AdapterSyncJob; deduped: boolean }> {
  if (!args.orgId || !args.providerId || !args.objectType || !args.externalId) {
    throw new AdapterConfigurationError('Adapter job workspace, provider, object type and external id are required');
  }
  const now = args.now ?? new Date();
  const idempotencyKey = args.idempotencyKey ??
    `adapter:${args.providerId}:${args.objectType}:${args.externalId}`;
  const existing = await jobs(db).findOne({
    orgId: args.orgId,
    providerId: args.providerId,
    idempotencyKey,
  }) as AdapterSyncJob | null;
  if (existing) return { job: existing, deduped: true };

  const job: AdapterSyncJob = {
    orgId: args.orgId,
    providerId: args.providerId,
    direction: args.direction ?? 'outbound',
    objectType: args.objectType,
    externalId: args.externalId,
    idempotencyKey,
    payload: args.payload,
    status: 'queued',
    attempts: 0,
    maxAttempts: args.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    availableAt: now,
    createdAt: now,
    updatedAt: now,
  };
  await jobs(db).insertOne(job as unknown as Record<string, unknown>);
  return { job, deduped: false };
}

export async function processNextAdapterJob(
  db: AdapterJobDb,
  args: {
    orgId: string;
    provider: AdapterProvider | null;
    providerId?: string;
    scopes?: string[];
    now?: Date;
    leaseOwner?: string;
  },
): Promise<'processed' | 'failed' | 'dead' | 'empty'> {
  // Missing configuration is never success: refuse before claiming any job.
  if (!args.provider) {
    throw new AdapterConfigurationError('No adapter provider is configured for this workspace');
  }
  const now = args.now ?? new Date();
  const leaseOwner = args.leaseOwner ?? randomUUID();
  const filter: Record<string, unknown> = {
    orgId: args.orgId,
    status: { $in: ['queued', 'processing'] },
    $and: [
      {
        $or: [
          { availableAt: { $exists: false } },
          { availableAt: { $lte: now } },
        ],
      },
      {
        $or: [
          { lockedUntil: { $exists: false } },
          { lockedUntil: { $lte: now } },
        ],
      },
    ],
  };
  if (args.providerId) filter.providerId = args.providerId;
  const claimed = await jobs(db).findOneAndUpdate(filter, {
    $set: {
      status: 'processing',
      leaseOwner,
      lockedUntil: new Date(now.getTime() + LEASE_MS),
      updatedAt: now,
    },
    $inc: { attempts: 1 },
  }, { returnDocument: 'after', sort: { createdAt: 1 } }) as AdapterSyncJob | null;
  if (!claimed) return 'empty';

  const jobId = String(claimed._id);
  const attempts = Number(claimed.attempts ?? 1);
  try {
    if (args.scopes) {
      assertAdapterScopes(args.scopes, requiredScope(String(claimed.objectType), claimed.direction ?? 'outbound'));
    }
    const result = await withSpan('adapter.push', {
      provider: args.provider.name,
      kind: String(claimed.objectType),
      orgId: args.orgId,
    }, () => args.provider!.push({
      idempotencyKey: String(claimed.idempotencyKey),
      objectType: String(claimed.objectType),
      payload: claimed.payload,
      ...(claimed.checkpoint ? { checkpoint: claimed.checkpoint } : {}),
      attempt: attempts,
    }));

    const items = Array.isArray(claimed.payload.items) ? claimed.payload.items as Array<Record<string, unknown>> : null;
    const completedIds = result.completedExternalIds;
    if (items && completedIds && completedIds.length < items.length) {
      const remaining = items.filter((item) => !completedIds.includes(String(item.externalId ?? '')));
      const checkpoint = {
        ...(claimed.checkpoint ?? {}),
        ...(result.checkpoint ?? {}),
        completedExternalIds: [
          ...new Set([
            ...((claimed.checkpoint?.completedExternalIds as string[] | undefined) ?? []),
            ...completedIds,
          ]),
        ],
      };
      await jobs(db).updateOne(
        { _id: claimed._id, orgId: args.orgId, leaseOwner },
        {
          $set: {
            status: 'queued',
            payload: { ...claimed.payload, items: remaining },
            checkpoint,
            availableAt: new Date(),
            updatedAt: new Date(),
            lastErrorClass: undefined,
          },
          $unset: { leaseOwner: '', lockedUntil: '' },
        },
      );
      logEvent('info', 'adapter.batch.partial', { orgId: args.orgId, provider: args.provider.name, count: remaining.length });
      return 'failed';
    }

    await jobs(db).updateOne(
      { _id: claimed._id, orgId: args.orgId, leaseOwner },
      {
        $set: {
          status: 'completed',
          completedAt: new Date(),
          updatedAt: new Date(),
          ...(result.externalId ? { resultExternalId: result.externalId } : {}),
          ...(result.providerCursor ? { providerCursor: result.providerCursor } : {}),
          ...(result.checkpoint ? { checkpoint: result.checkpoint } : {}),
        },
        $unset: { leaseOwner: '', lockedUntil: '', lastError: '', lastErrorClass: '' },
      },
    );
    return 'processed';
  } catch (error) {
    const errorClass = error instanceof Error ? error.name : 'UnknownError';
    const retryAfterMs = error instanceof AdapterProviderError ? error.retryAfterMs : undefined;
    const retryable = !(error instanceof AdapterProviderError) || error.retryable;
    const terminal = !retryable || attempts >= Number(claimed.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    logError('adapter.job.failed', error, { orgId: args.orgId, provider: args.provider.name, kind: String(claimed.objectType) });
    await jobs(db).updateOne(
      { _id: claimed._id, orgId: args.orgId, leaseOwner },
      {
        $set: {
          status: terminal ? 'dead' : 'queued',
          availableAt: new Date(now.getTime() + adapterRetryDelayMs(attempts, retryAfterMs)),
          lastErrorClass: errorClass,
          lastError: error instanceof Error ? error.message.slice(0, 500) : 'adapter job failed',
          updatedAt: new Date(),
        },
        $unset: { leaseOwner: '', lockedUntil: '' },
      },
    );
    void jobId;
    return terminal ? 'dead' : 'failed';
  }
}

export async function drainAdapterJobs(
  db: AdapterJobDb,
  args: Parameters<typeof processNextAdapterJob>[1] & { limit?: number },
): Promise<{ processed: number; failed: number; dead: number }> {
  const bounded = Math.max(1, Math.min(200, Math.floor(args.limit ?? 25) || 25));
  let processed = 0;
  let failed = 0;
  let dead = 0;
  for (let i = 0; i < bounded; i += 1) {
    const result = await processNextAdapterJob(db, args);
    if (result === 'empty') break;
    if (result === 'processed') processed += 1;
    else if (result === 'dead') dead += 1;
    else failed += 1;
  }
  return { processed, failed, dead };
}

/** Operator action: move a dead-lettered job back to the queue with a fresh budget. */
export async function requeueAdapterJob(
  db: AdapterJobDb,
  args: { orgId: string; jobId: string; now?: Date },
): Promise<boolean> {
  const result = await jobs(db).updateOne(
    { _id: args.jobId, orgId: args.orgId, status: 'dead' },
    {
      $set: {
        status: 'queued',
        attempts: 0,
        availableAt: args.now ?? new Date(),
        updatedAt: args.now ?? new Date(),
      },
      $unset: { lastError: '', lastErrorClass: '', leaseOwner: '', lockedUntil: '' },
    },
  ) as { modifiedCount?: number };
  return result.modifiedCount === 1;
}

export async function reconcileAdapterJobs(
  db: AdapterJobDb,
  orgId: string,
): Promise<{
  countsByStatus: Record<string, number>;
  oldestQueuedAgeMs: number | null;
  deadJobs: Array<{ id: string; objectType: string; externalId: string; errorClass?: string }>;
}> {
  const countsByStatus: Record<string, number> = {};
  for (const status of ['queued', 'processing', 'completed', 'failed', 'dead']) {
    countsByStatus[status] = await jobs(db).countDocuments({ orgId, status });
  }
  const queued = await jobs(db).find({ orgId, status: { $in: ['queued', 'processing'] } }).toArray() as unknown as AdapterSyncJob[];
  const now = Date.now();
  const oldestQueuedAgeMs = queued.length
    ? Math.max(0, now - Math.min(...queued.map((job) => new Date(job.createdAt).getTime())))
    : null;
  const deadJobs = (await jobs(db).find({ orgId, status: 'dead' }).toArray() as unknown as AdapterSyncJob[])
    .map((job) => ({
      id: String(job._id),
      objectType: String(job.objectType),
      externalId: String(job.externalId),
      ...(job.lastErrorClass ? { errorClass: String(job.lastErrorClass) } : {}),
    }));
  return { countsByStatus, oldestQueuedAgeMs, deadJobs };
}
