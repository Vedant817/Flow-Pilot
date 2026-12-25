import { createHash } from 'node:crypto';
import type { AdapterObjectType } from './dto';

export interface AdapterMappingRecord {
  orgId: string;
  providerId: string;
  objectType: AdapterObjectType | string;
  externalId: string;
  localId?: string;
  localOrderId?: string;
  lastSequence?: number;
  lastEventId?: string;
  payloadHash?: string;
  updatedAt: Date;
  createdAt: Date;
}

interface MappingCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
}

export interface AdapterMappingDb {
  collection(name: string): MappingCollection;
}

export function adapterMappingKey(args: {
  workspaceId: string;
  providerId: string;
  objectType: string;
  externalId: string;
}): string {
  return [args.workspaceId, args.providerId, args.objectType, args.externalId].join('\0');
}

export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function mappings(db: AdapterMappingDb): MappingCollection {
  return db.collection('adapter_mappings');
}

export async function resolveMapping(
  db: AdapterMappingDb,
  args: { orgId: string; providerId: string; objectType: string; externalId: string },
): Promise<AdapterMappingRecord | null> {
  return mappings(db).findOne({
    orgId: args.orgId,
    providerId: args.providerId,
    objectType: args.objectType,
    externalId: args.externalId,
  }) as Promise<AdapterMappingRecord | null>;
}

export async function upsertMapping(
  db: AdapterMappingDb,
  args: {
    orgId: string;
    providerId: string;
    objectType: string;
    externalId: string;
    localId?: string;
    localOrderId?: string;
    lastSequence?: number;
    lastEventId?: string;
    hash?: string;
    now?: Date;
  },
): Promise<AdapterMappingRecord> {
  const now = args.now ?? new Date();
  const existing = await resolveMapping(db, args);
  const record: AdapterMappingRecord = {
    orgId: args.orgId,
    providerId: args.providerId,
    objectType: args.objectType,
    externalId: args.externalId,
    ...(args.localId ?? existing?.localId ? { localId: args.localId ?? existing?.localId } : {}),
    ...(args.localOrderId ?? existing?.localOrderId ? { localOrderId: args.localOrderId ?? existing?.localOrderId } : {}),
    ...(args.lastSequence !== undefined || existing?.lastSequence !== undefined
      ? { lastSequence: args.lastSequence ?? existing?.lastSequence }
      : {}),
    ...(args.lastEventId ?? existing?.lastEventId ? { lastEventId: args.lastEventId ?? existing?.lastEventId } : {}),
    ...(args.hash ?? existing?.payloadHash ? { payloadHash: args.hash ?? existing?.payloadHash } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await mappings(db).updateOne(
    {
      orgId: args.orgId,
      providerId: args.providerId,
      objectType: args.objectType,
      externalId: args.externalId,
    },
    { $set: record },
    { upsert: true },
  );
  return record;
}

/**
 * Explicit source-of-truth rules. The adapter/provider is authoritative for
 * external catalog/stock observations and external order/shipment facts;
 * FlowPoint is authoritative for local fulfilment, receipt quantities, and
 * settlement state. Equal revisions with different payloads never silently
 * overwrite: they require operator reconciliation.
 */
export const SOURCE_OF_TRUTH: Readonly<Record<string, { systemOfRecord: string; rule: string }>> = {
  product: { systemOfRecord: 'provider', rule: 'Newer provider revision wins for catalog fields; local SKU identity never changes.' },
  stock: { systemOfRecord: 'provider-observation', rule: 'Provider on-hand is applied through the canonical adjustment command; equal-revision divergence is a conflict.' },
  order: { systemOfRecord: 'provider', rule: 'Provider owns external order existence/lines; local fulfilment status always wins locally.' },
  shipment: { systemOfRecord: 'provider', rule: 'Carrier/WMS tracking facts win; local dispatch remains the only fulfilment writer.' },
  return: { systemOfRecord: 'split', rule: 'Provider owns return existence/reason; local receipt quantities win for received units.' },
  credit_memo: { systemOfRecord: 'split', rule: 'Provider owns amount/reference; local settlement state wins until confirmed locally.' },
};

export type SyncDecision = 'create' | 'update' | 'skip-identical' | 'conflict';

export function decideSyncAction(args: {
  objectType: string;
  localExists: boolean;
  localUpdatedAt?: string | Date | null;
  remoteUpdatedAt?: string | Date | null;
  localHash?: string | null;
  remoteHash?: string | null;
}): SyncDecision {
  if (!args.localExists) return 'create';
  if (args.localHash && args.remoteHash && args.localHash === args.remoteHash) return 'skip-identical';
  const localTime = args.localUpdatedAt ? new Date(args.localUpdatedAt).getTime() : NaN;
  const remoteTime = args.remoteUpdatedAt ? new Date(args.remoteUpdatedAt).getTime() : NaN;
  if (Number.isFinite(localTime) && Number.isFinite(remoteTime)) {
    if (remoteTime > localTime) return 'update';
    if (remoteTime < localTime) return 'skip-identical';
    return args.localHash && args.remoteHash && args.localHash !== args.remoteHash ? 'conflict' : 'skip-identical';
  }
  return 'update';
}
