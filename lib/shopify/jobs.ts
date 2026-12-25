import { randomUUID } from 'crypto';
import type { ShopifyHttp } from '@/lib/shopify/oauth';
import type { Document } from 'mongodb';
import { handleShopifyJob, type SyncDb } from '@/lib/shopify/sync';
import { recomputeScoreboard } from '@/lib/scoreboard/recompute';

const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 5;

interface JobCollection {
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<Document | null>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): Promise<unknown>;
}

interface JobDb {
  collection(name: string): JobCollection;
}

function retryDelayMs(attempts: number): number {
  return Math.min(15 * 60_000, 5_000 * 2 ** Math.min(attempts, 8));
}

export async function processNextShopifyJob(
  db: SyncDb & JobDb,
  orgId: string,
  http: ShopifyHttp,
  now = new Date(),
): Promise<'processed' | 'failed' | 'empty'> {
  const jobs = db.collection('shopify_jobs') as unknown as JobCollection;
  const leaseOwner = randomUUID();
  const job = await jobs.findOneAndUpdate(
    {
      orgId,
      status: { $in: ['queued', 'processing'] },
      $or: [
        { availableAt: { $exists: false } },
        { availableAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: 'processing',
        lockedUntil: new Date(now.getTime() + LEASE_MS),
        leaseOwner,
      },
      $inc: { attempts: 1 },
    },
    { returnDocument: 'after', sort: { createdAt: 1 } },
  );
  if (!job) return 'empty';

  try {
    await handleShopifyJob(db, {
      orgId: String(job.orgId),
      shopDomain: String(job.shopDomain),
      type: String(job.type),
      topic: job.topic ? String(job.topic) : undefined,
      productId: job.productId ? String(job.productId) : undefined,
      orderId: job.orderId ? String(job.orderId) : undefined,
    }, http, now);
    await jobs.updateOne(
      { _id: job._id, orgId, leaseOwner },
      {
        $set: { status: 'completed', processedAt: new Date() },
        $unset: { lockedUntil: '', leaseOwner: '', lastError: '' },
      },
    );
    return 'processed';
  } catch (error) {
    const attempts = Number(job.attempts ?? 1);
    const terminal = attempts >= MAX_ATTEMPTS;
    await jobs.updateOne(
      { _id: job._id, orgId, leaseOwner },
      {
        $set: {
          status: terminal ? 'failed' : 'queued',
          availableAt: new Date(Date.now() + retryDelayMs(attempts)),
          lastError: String(error instanceof Error ? error.message : error).slice(0, 500),
        },
        $unset: { lockedUntil: '', leaseOwner: '' },
      },
    );
    return 'failed';
  }
}

export async function processRecomputeRequests(
  db: SyncDb & JobDb,
  orgId: string,
  now = new Date(),
): Promise<number> {
  let processed = 0;
  for (let index = 0; index < 10; index++) {
    const requests = db.collection('scoreboard_recompute_requests') as unknown as JobCollection;
    const leaseOwner = randomUUID();
    const request = await requests.findOneAndUpdate(
      { orgId, status: 'pending' },
      {
        $set: {
          status: 'processing',
          lockedUntil: new Date(now.getTime() + LEASE_MS),
          leaseOwner,
        },
      },
      { returnDocument: 'after', sort: { createdAt: 1 } },
    );
    if (!request) break;
    try {
      await recomputeScoreboard(db, orgId, { now });
      await requests.updateOne(
        { _id: request._id, orgId, leaseOwner },
        {
          $set: { status: 'done', processedAt: new Date() },
          $unset: { lockedUntil: '', leaseOwner: '' },
        },
      );
      processed += 1;
    } catch (error) {
      await requests.updateOne(
        { _id: request._id, orgId, leaseOwner },
        {
          $set: {
            status: 'pending',
            lastError: String(error instanceof Error ? error.message : error).slice(0, 500),
          },
          $unset: { lockedUntil: '', leaseOwner: '' },
        },
      );
      break;
    }
  }
  return processed;
}

/** Enqueue a full bootstrap (the reconcile pass) for one workspace. */
export async function enqueueBootstrapJob(
  db: SyncDb,
  orgId: string,
  shopDomain: string,
  now = new Date(),
): Promise<void> {
  await db.collection('shopify_jobs').insertOne({
    orgId,
    shopDomain,
    type: 'shopify/bootstrap-sync',
    status: 'queued',
    attempts: 0,
    createdAt: now,
  });
}

export interface WorkspaceDrainResult {
  orgId: string;
  processed: number;
  failed: number;
  recomputed: number;
}

/**
 * Periodic reconcile sweep used by the scheduled cron: enqueue a bootstrap
 * resync for every workspace with an active shop, then drain its queue.
 * A failure in one workspace never stops the sweep.
 */
export async function drainAllShopifyWorkspaces(
  db: SyncDb & JobDb,
  http: ShopifyHttp,
  limitPerOrg = 10,
  now = new Date(),
): Promise<WorkspaceDrainResult[]> {
  const orgIds = await db.collection('shop_connections').distinct('orgId', { status: 'active' });
  const results: WorkspaceDrainResult[] = [];
  for (const value of orgIds) {
    const orgId = String(value);
    const connection = await db.collection('shop_connections').findOne({
      orgId,
      status: 'active',
    });
    if (connection?.shopDomain) {
      await enqueueBootstrapJob(db, orgId, String(connection.shopDomain), now);
    }
    const drained = await drainShopifyJobs(db, orgId, http, limitPerOrg);
    results.push({ orgId, ...drained });
  }
  return results;
}

export async function drainShopifyJobs(
  db: SyncDb & JobDb,
  orgId: string,
  http: ShopifyHttp,
  limit = 10,
): Promise<{ processed: number; failed: number; recomputed: number }> {
  const bounded = Math.max(1, Math.min(50, Math.floor(limit) || 10));
  let processed = 0;
  let failed = 0;
  for (let index = 0; index < bounded; index++) {
    const result = await processNextShopifyJob(db, orgId, http);
    if (result === 'empty') break;
    if (result === 'processed') processed += 1;
    else failed += 1;
  }
  const recomputed = await processRecomputeRequests(db, orgId);
  return { processed, failed, recomputed };
}
