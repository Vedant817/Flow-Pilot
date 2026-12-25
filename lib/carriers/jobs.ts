import { randomUUID } from 'crypto';
import type { Document } from 'mongodb';
import type { CarrierProvider } from './provider';
import { withSpan } from '@/lib/observability/telemetry';

export interface CarrierJobCollection {
  findOne(filter: Record<string, unknown>): Promise<Document | null>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<Document | null>;
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>;
  insertOne(doc: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

export interface CarrierJobsDb {
  collection(name: string): CarrierJobCollection;
}

const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 5;

function retryDelayMs(attempts: number): number {
  return Math.min(15 * 60_000, 5_000 * 2 ** Math.min(attempts, 8));
}

export async function enqueueLabelJob(
  db: CarrierJobsDb,
  job: { orgId: string; shipmentId: string; requestKey: string; now?: Date; session?: unknown },
): Promise<void> {
  await db.collection('carrier_jobs').insertOne({
    orgId: job.orgId,
    shipmentId: job.shipmentId,
    type: 'label.create',
    requestKey: job.requestKey,
    status: 'queued',
    attempts: 0,
    availableAt: job.now ?? new Date(),
    createdAt: job.now ?? new Date(),
  }, job.session ? { session: job.session } : undefined);
}

/**
 * Drain queued label jobs for one workspace. Provider calls happen here —
 * outside any Mongo transaction — with the job's requestKey as the provider
 * idempotency key, so a retry after a timeout reuses the created label.
 */
export async function processCarrierJobs(
  db: CarrierJobsDb,
  orgId: string,
  provider: CarrierProvider,
  limit = 10,
  now = new Date(),
): Promise<{ processed: number; failed: number }> {
  const bounded = Math.max(1, Math.min(50, Math.floor(limit) || 10));
  let processed = 0;
  let failed = 0;

  for (let index = 0; index < bounded; index++) {
    const leaseOwner = randomUUID();
    const job = await db.collection('carrier_jobs').findOneAndUpdate(
      {
        orgId,
        status: { $in: ['queued', 'processing'] },
        availableAt: { $lte: now },
        $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lte: now } }],
      },
      {
        $set: { status: 'processing', leaseOwner, lockedUntil: new Date(now.getTime() + LEASE_MS) },
        $inc: { attempts: 1 },
      },
      { returnDocument: 'after', sort: { createdAt: 1 } },
    );
    if (!job) break;

    try {
      const shipment = await db.collection('shipments').findOne({ _id: job.shipmentId, orgId });
      if (!shipment) throw new Error('Shipment not found for label job');
      if (shipment.label?.requestKey === job.requestKey && shipment.label?.labelId) {
        await completeJob(db, job, orgId, leaseOwner, shipment.label.labelId);
        processed += 1;
        continue;
      }
      const label = await withSpan('carrier.label.create', { provider: String(shipment.carrier ?? ''), orgId }, () => provider.createLabel({
        requestKey: String(job.requestKey),
        shipmentId: String(job.shipmentId),
        carrier: String(shipment.carrier),
        trackingNumber: String(shipment.trackingNumber),
        dropoff: shipment.dropoff,
        parcel: shipment.parcel,
      }));
      await db.collection('shipments').updateOne(
        { _id: job.shipmentId, orgId },
        {
          $set: {
            label: {
              provider: label.provider,
              labelId: label.labelId,
              labelUrl: label.labelUrl,
              requestKey: String(job.requestKey),
              createdAt: new Date(),
            },
            ...(shipment.status === 'label_created' ? { status: 'shipped' } : {}),
          },
        },
      );
      await completeJob(db, job, orgId, leaseOwner, label.labelId);
      processed += 1;
    } catch (error) {
      const attempts = Number(job.attempts ?? 1);
      const terminal = attempts >= MAX_ATTEMPTS;
      await db.collection('carrier_jobs').updateOne(
        { _id: job._id, orgId, leaseOwner },
        {
          $set: {
            status: terminal ? 'failed' : 'queued',
            availableAt: new Date(Date.now() + retryDelayMs(attempts)),
            lastError: String(error instanceof Error ? error.message : error).slice(0, 500),
          },
          $unset: { leaseOwner: '', lockedUntil: '' },
        },
      );
      failed += 1;
    }
  }
  return { processed, failed };
}

async function completeJob(
  db: CarrierJobsDb,
  job: Document,
  orgId: string,
  leaseOwner: string,
  labelId: string,
): Promise<void> {
  await db.collection('carrier_jobs').updateOne(
    { _id: job._id, orgId, leaseOwner },
    {
      $set: { status: 'completed', labelId, processedAt: new Date() },
      $unset: { leaseOwner: '', lockedUntil: '', lastError: '' },
    },
  );
}
