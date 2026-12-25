import { payloadHash, resolveMapping, upsertMapping } from './mappings';

export interface AdapterWebhookEvent {
  eventId: string;
  sequence?: number;
  objectType: string;
  externalId: string;
  occurredAt?: string;
  data: Record<string, unknown>;
}

export type WebhookProcessResult =
  | { status: 'applied'; sequence?: number }
  | { status: 'duplicate' }
  | { status: 'stale'; lastSequence: number };

interface ReceiptCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
}

export interface AdapterWebhookDb {
  collection(name: string): ReceiptCollection;
}

/**
 * Deduped, order-aware webhook application:
 * - a completed receipt for the same provider event id is a duplicate;
 * - an event whose per-object sequence is not newer than the last applied
 *   sequence is stale (covers out-of-order delivery);
 * - otherwise the injected canonical handler runs exactly once, then the
 *   mapping sequence advances. Handler failures mark the receipt failed so
 *   the provider may redeliver safely.
 */
export async function processAdapterWebhook(args: {
  db: AdapterWebhookDb;
  orgId: string;
  providerId: string;
  event: AdapterWebhookEvent;
  apply: (event: AdapterWebhookEvent) => Promise<unknown>;
  now?: Date;
}): Promise<WebhookProcessResult> {
  const { db, orgId, providerId, event } = args;
  const now = args.now ?? new Date();
  const receipts = db.collection('adapter_webhook_receipts') as unknown as ReceiptCollection;
  const receiptFilter = { orgId, providerId, eventId: event.eventId };
  const existingReceipt = await receipts.findOne(receiptFilter);
  if (existingReceipt?.status === 'completed') return { status: 'duplicate' };

  const mapping = await resolveMapping(db, {
    orgId,
    providerId,
    objectType: event.objectType,
    externalId: event.externalId,
  });
  if (event.sequence !== undefined && mapping?.lastSequence !== undefined && event.sequence <= mapping.lastSequence) {
    await receipts.updateOne(receiptFilter, {
      $set: {
        orgId, providerId, eventId: event.eventId,
        objectType: event.objectType, externalId: event.externalId,
        sequence: event.sequence, status: 'completed', outcome: 'stale',
        createdAt: existingReceipt?.createdAt ?? now, updatedAt: now,
      },
    }, { upsert: true });
    return { status: 'stale', lastSequence: mapping.lastSequence };
  }

  await receipts.updateOne(receiptFilter, {
    $set: {
      orgId, providerId, eventId: event.eventId,
      objectType: event.objectType, externalId: event.externalId,
      ...(event.sequence !== undefined ? { sequence: event.sequence } : {}),
      status: 'processing',
      createdAt: existingReceipt?.createdAt ?? now,
      updatedAt: now,
    },
  }, { upsert: true });

  try {
    await args.apply(event);
  } catch (error) {
    await receipts.updateOne(receiptFilter, {
      $set: {
        status: 'failed',
        errorClass: error instanceof Error ? error.name : 'UnknownError',
        updatedAt: new Date(),
      },
    });
    throw error;
  }

  await upsertMapping(db, {
    orgId,
    providerId,
    objectType: event.objectType,
    externalId: event.externalId,
    lastSequence: event.sequence ?? mapping?.lastSequence,
    lastEventId: event.eventId,
    hash: payloadHash(event.data),
    now: new Date(),
  });
  await receipts.updateOne(receiptFilter, {
    $set: { status: 'completed', outcome: 'applied', updatedAt: new Date() },
    $unset: { errorClass: '' },
  });
  return { status: 'applied', ...(event.sequence !== undefined ? { sequence: event.sequence } : {}) };
}
