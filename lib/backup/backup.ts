import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { BSON } from 'mongodb';

const EJSON = BSON.EJSON;
import { TENANT_COLLECTIONS } from '@/lib/migrations/workspace';

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupError';
  }
}

/**
 * Canonical collections included in a logical backup. Derived demo/reference
 * imports and short-lived runtime buckets/locks/OAuth states are excluded:
 * they are reproducible or must never be replayed into a restored system.
 */
export const BACKUP_COLLECTIONS = Array.from(new Set([
  ...TENANT_COLLECTIONS,
  'action_events', 'allocation_requests', 'allocation_shortages', 'carrier_jobs',
  'exceptions', 'flowpoint_inventory', 'flowpoint_orders', 'gmail_incidents',
  'adapter_mappings', 'adapter_sync_jobs', 'adapter_webhook_receipts',
  'integration_cursors', 'notification_jobs', 'org_billing', 'outbox_admin_audit',
  'partial_cancellations', 'processed_gmail_messages', 'rfm_thresholds',
  'scoreboard_recompute_requests', 'shipment_tracking_events', 'shop_connections',
  'shopify_jobs', 'sku_archive_requests', 'sync_cursors', 'tracking_link_rotations',
  'webhook_receipts',
])).sort();

export const EXCLUDED_COLLECTION_PREFIXES = ['demo_', 'reference_'] as const;
export const EPHEMERAL_COLLECTIONS = [
  'distributed_locks', 'oauth_states', 'rate_limit_buckets', 'data_imports',
] as const;

export interface BackupCollectionLike {
  find(filter?: Record<string, unknown>, options?: Record<string, unknown>): unknown;
  countDocuments(filter?: Record<string, unknown>): Promise<number>;
  listIndexes(): { toArray(): Promise<unknown[]> };
  listSearchIndexes?: () => AsyncIterable<{ name?: unknown; type?: unknown; definition?: unknown }>;
  createSearchIndex?: (definition: Record<string, unknown>) => Promise<unknown>;
  createIndex?: (keys: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
  insertMany?: (docs: Record<string, unknown>[], options?: Record<string, unknown>) => Promise<unknown>;
}

export interface BackupDbLike {
  collection(name: string): BackupCollectionLike;
  databaseName?: string;
}

export interface BackupIndexSpec {
  name: string;
  key: Record<string, unknown>;
  options: Record<string, unknown>;
}

export interface BackupSearchIndexSpec {
  name: string;
  type?: string;
  definition?: unknown;
}

export interface BackupCollectionManifest {
  name: string;
  count: number;
  sha256: string;
  bytes: number;
  indexes: BackupIndexSpec[];
  searchIndexes: BackupSearchIndexSpec[];
}

export type OutboxStateCounts = Record<string, number>;

export interface BackupManifest {
  format: 'flowpilot-backup';
  version: 1;
  backupId: string;
  createdAt: string;
  sourceDatabase?: string;
  snapshot: {
    method: 'transaction' | 'sequential';
    consistent: boolean;
    startedAt: string;
    finishedAt: string;
    warnings: string[];
  };
  outbox: { countsByStatus: OutboxStateCounts };
  collections: BackupCollectionManifest[];
  totalDocuments: number;
  payloadBytes: number;
}

export interface BackupSnapshot {
  manifest: BackupManifest;
  payload: string;
}

export interface RestoreVerification {
  ok: boolean;
  backupId: string;
  restoredCounts: Record<string, number>;
  ownership: {
    scopedDocuments: number;
    legacyUnscopedDocuments: number;
    invalidOwnershipDocuments: number;
  };
  exceptions: string[];
}

const MAGIC = Buffer.from('FPBACKUP1\n', 'utf8');
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const OUTBOX_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const;

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function parseBackupKey(value: string | undefined): Buffer {
  if (!value?.trim()) throw new BackupError('BACKUP_ENCRYPTION_KEY is required');
  const raw = value.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) key = Buffer.from(raw, 'hex');
  else {
    try {
      key = Buffer.from(raw, 'base64url');
    } catch {
      throw new BackupError('BACKUP_ENCRYPTION_KEY must decode to 32 bytes');
    }
  }
  if (key.length !== 32) throw new BackupError('BACKUP_ENCRYPTION_KEY must decode to 32 bytes');
  return key;
}

function keyFingerprint(key: Buffer): string {
  return sha256Hex(key).slice(0, 12);
}

interface ArtifactHeader {
  format: 'flowpilot-backup';
  version: 1;
  backupId: string;
  createdAt: string;
  keyFingerprint: string;
  iv: string;
  tag?: string;
  plaintextSha256: string;
  plaintextBytes: number;
}

function headerAad(headerWithoutTag: ArtifactHeader): Buffer {
  const length = Buffer.alloc(4);
  const json = Buffer.from(JSON.stringify(headerWithoutTag), 'utf8');
  length.writeUInt32BE(json.length, 0);
  return Buffer.concat([MAGIC, length, json]);
}

export function encryptBackupPayload(
  payload: string | Buffer,
  opts: { key: Buffer; backupId?: string; createdAt?: string },
): Buffer {
  const key = opts.key;
  if (key.length !== 32) throw new BackupError('Backup key must be 32 bytes');
  const plain = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const headerWithoutTag: ArtifactHeader = {
    format: 'flowpilot-backup',
    version: 1,
    backupId: opts.backupId ?? randomUUID(),
    createdAt: opts.createdAt ?? new Date().toISOString(),
    keyFingerprint: keyFingerprint(key),
    iv: randomBytes(12).toString('base64url'),
    plaintextSha256: sha256Hex(plain),
    plaintextBytes: plain.length,
  };
  const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(headerWithoutTag.iv, 'base64url'));
  cipher.setAAD(headerAad(headerWithoutTag));
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const header: ArtifactHeader = { ...headerWithoutTag, tag: cipher.getAuthTag().toString('base64url') };
  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(headerJson.length, 0);
  return Buffer.concat([MAGIC, length, headerJson, ciphertext]);
}

export function decryptBackupPayload(
  artifact: Buffer,
  opts: { key: Buffer },
): { payload: string; backupId: string; createdAt: string } {
  try {
    if (opts.key.length !== 32) throw new Error('bad key length');
    if (artifact.length < MAGIC.length + 4 || !artifact.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error('bad magic');
    }
    const headerLength = artifact.readUInt32BE(MAGIC.length);
    if (headerLength <= 0 || headerLength > 64 * 1024) throw new Error('bad header length');
    const headerStart = MAGIC.length + 4;
    const headerEnd = headerStart + headerLength;
    if (headerEnd > artifact.length) throw new Error('truncated header');
    const header = JSON.parse(artifact.subarray(headerStart, headerEnd).toString('utf8')) as ArtifactHeader;
    if (header.format !== 'flowpilot-backup' || header.version !== 1 || !header.tag || !header.iv || !header.backupId) {
      throw new Error('bad header');
    }
    if (header.keyFingerprint !== keyFingerprint(opts.key)) throw new Error('wrong key');
    const { tag, ...headerWithoutTag } = header;
    const decipher = createDecipheriv('aes-256-gcm', opts.key, Buffer.from(header.iv, 'base64url'));
    decipher.setAAD(headerAad(headerWithoutTag));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const plain = Buffer.concat([
      decipher.update(artifact.subarray(headerEnd)),
      decipher.final(),
    ]);
    if (plain.length !== header.plaintextBytes || sha256Hex(plain) !== header.plaintextSha256) {
      throw new Error('plaintext mismatch');
    }
    return { payload: plain.toString('utf8'), backupId: header.backupId, createdAt: header.createdAt };
  } catch {
    throw new BackupError('Backup artifact is corrupt or the encryption key is wrong');
  }
}

export function serializeDocument(doc: unknown): string {
  return EJSON.stringify(doc, { relaxed: false }) as string;
}

function parseDocument(line: string): Record<string, unknown> {
  const parsed = EJSON.parse(line, { relaxed: false }) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BackupError('Backup payload contains a non-object document');
  }
  return parsed as Record<string, unknown>;
}

async function readAll(cursor: unknown): Promise<Record<string, unknown>[]> {
  if (cursor && typeof cursor === 'object' && 'toArray' in cursor &&
    typeof (cursor as { toArray: unknown }).toArray === 'function') {
    return (await (cursor as { toArray(): Promise<unknown[]> }).toArray()) as Record<string, unknown>[];
  }
  const docs: Record<string, unknown>[] = [];
  for await (const doc of cursor as AsyncIterable<unknown>) {
    docs.push(doc as Record<string, unknown>);
  }
  return docs;
}

function plainJson(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  // Relaxed mode keeps index key directions (1/-1) and option numbers as JS
  // numbers; relaxed:false would wrap them in $numberInt objects that
  // createIndex rejects on restore.
  return JSON.parse(EJSON.stringify(value, { relaxed: true }) as string) as Record<string, unknown>;
}

async function captureIndexes(collection: BackupCollectionLike): Promise<BackupIndexSpec[]> {
  try {
    const indexes = await collection.listIndexes().toArray();
    return indexes.map((idx) => {
      const record = idx as { name?: unknown; key?: unknown; [k: string]: unknown };
      const options = plainJson(record);
      delete options.name;
      delete options.key;
      delete options.v;
      delete options.ns;
      delete options.background;
      return {
        name: String(record.name ?? ''),
        key: plainJson(record.key),
        options,
      };
    }).filter((idx) => idx.name.length > 0);
  } catch {
    return [];
  }
}

async function captureSearchIndexes(collection: BackupCollectionLike): Promise<BackupSearchIndexSpec[]> {
  if (typeof collection.listSearchIndexes !== 'function') return [];
  try {
    const out: BackupSearchIndexSpec[] = [];
    for await (const idx of collection.listSearchIndexes()) {
      if (typeof idx.name !== 'string') continue;
      out.push({
        name: idx.name,
        ...(typeof idx.type === 'string' ? { type: idx.type } : {}),
        ...(idx.definition !== undefined ? { definition: plainJson(idx.definition) } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function outboxCounts(db: BackupDbLike, session?: unknown): Promise<OutboxStateCounts> {
  const counts: OutboxStateCounts = {};
  try {
    const collection = db.collection('outbox_events');
    for (const status of OUTBOX_STATUSES) {
      counts[status] = await collection.countDocuments(
        session ? ({ status } as Record<string, unknown>) : { status },
      );
    }
  } catch {
    // A missing outbox collection in a disposable drill is reported as empty.
  }
  return counts;
}

export async function createBackupSnapshot(db: BackupDbLike, opts: {
  collections?: string[];
  session?: unknown;
  transactional?: boolean;
  backupId?: string;
  now?: Date;
  maxBytes?: number;
}): Promise<BackupSnapshot> {
  const startedAt = opts.now ?? new Date();
  const backupId = opts.backupId ?? randomUUID();
  const names = [...(opts.collections ?? BACKUP_COLLECTIONS)];
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const warnings: string[] = [];
  const outboxBefore = await outboxCounts(db, opts.session);
  const sections: string[] = [];
  const manifests: BackupCollectionManifest[] = [];
  let totalDocuments = 0;
  let payloadBytes = 0;

  for (const name of names) {
    const collection = db.collection(name);
    const [docs, indexes, searchIndexes] = await Promise.all([
      readAll(collection.find({}, opts.session ? { session: opts.session, sort: { _id: 1 } } : { sort: { _id: 1 } })),
      captureIndexes(collection),
      captureSearchIndexes(collection),
    ]);
    const lines = docs.map((doc) => serializeDocument(doc));
    const body = lines.length ? `${lines.join('\n')}\n` : '';
    const hash = sha256Hex(body);
    const bytes = Buffer.byteLength(body, 'utf8');
    payloadBytes += bytes;
    if (payloadBytes > maxBytes) throw new BackupError('Backup payload exceeds the configured size limit');
    totalDocuments += lines.length;
    manifests.push({ name, count: lines.length, sha256: hash, bytes, indexes, searchIndexes });
    sections.push(`@@collection ${name} count=${lines.length} sha256=${hash}`, body.endsWith('\n') ? body.slice(0, -1) : body, `@@end ${name}`);
  }

  const outboxAfter = await outboxCounts(db, opts.session);
  if (JSON.stringify(outboxBefore) !== JSON.stringify(outboxAfter)) {
    warnings.push('Outbox status counts changed during the backup window');
  }
  const transactional = opts.transactional === true;
  const manifest: BackupManifest = {
    format: 'flowpilot-backup',
    version: 1,
    backupId,
    createdAt: startedAt.toISOString(),
    ...(db.databaseName ? { sourceDatabase: db.databaseName } : {}),
    snapshot: {
      method: transactional ? 'transaction' : 'sequential',
      consistent: transactional,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      warnings,
    },
    outbox: { countsByStatus: outboxAfter },
    collections: manifests,
    totalDocuments,
    payloadBytes,
  };
  const payload = `${JSON.stringify(manifest)}\n${sections.join('\n')}\n`;
  if (Buffer.byteLength(payload, 'utf8') > maxBytes) {
    throw new BackupError('Backup payload exceeds the configured size limit');
  }
  return { manifest, payload };
}

export interface ParsedBackup {
  manifest: BackupManifest;
  collections: Map<string, Record<string, unknown>[]>;
}

export function parseBackupPayload(payload: string): ParsedBackup {
  const lines = payload.split('\n');
  if (!lines.length) throw new BackupError('Backup payload is corrupt');
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(lines[0]) as BackupManifest;
  } catch {
    throw new BackupError('Backup payload is corrupt');
  }
  if (manifest.format !== 'flowpilot-backup' || manifest.version !== 1 || !manifest.backupId ||
    !Array.isArray(manifest.collections)) {
    throw new BackupError('Backup payload is corrupt');
  }
  const collections = new Map<string, Record<string, unknown>[]>();
  const seen = new Set<string>();
  let currentName: string | null = null;
  let currentLines: string[] = [];

  const finishCollection = () => {
    if (!currentName) return;
    const expected = manifest.collections.find((entry) => entry.name === currentName);
    if (!expected) throw new BackupError('Backup payload is corrupt');
    const body = currentLines.length ? `${currentLines.join('\n')}\n` : '';
    if (currentLines.length !== expected.count || sha256Hex(body) !== expected.sha256 ||
      Buffer.byteLength(body, 'utf8') !== expected.bytes) {
      throw new BackupError('Backup payload failed collection hash verification');
    }
    const docs = currentLines.map(parseDocument);
    const ids = new Set<string>();
    for (const doc of docs) {
      if (!('_id' in doc)) throw new BackupError('Backup payload contains a document without _id');
      const id = serializeDocument(doc._id);
      if (ids.has(id)) throw new BackupError('Backup payload contains duplicate _id values');
      ids.add(id);
    }
    collections.set(currentName, docs);
    seen.add(currentName);
    currentName = null;
    currentLines = [];
  };

  for (const line of lines.slice(1)) {
    if (line.startsWith('@@collection ')) {
      if (currentName) throw new BackupError('Backup payload is corrupt');
      const match = /^@@collection (\S+) count=\d+ sha256=[0-9a-f]{64}$/.exec(line);
      if (!match) throw new BackupError('Backup payload is corrupt');
      currentName = match[1];
      if (seen.has(currentName) || collections.has(currentName)) {
        throw new BackupError('Backup payload is corrupt');
      }
      currentLines = [];
    } else if (line.startsWith('@@end ')) {
      const name = line.slice('@@end '.length).trim();
      if (!currentName || name !== currentName) throw new BackupError('Backup payload is corrupt');
      finishCollection();
    } else if (currentName) {
      if (line.length) currentLines.push(line);
    } else if (line.length) {
      throw new BackupError('Backup payload is corrupt');
    }
  }
  if (currentName) throw new BackupError('Backup payload is truncated');
  for (const entry of manifest.collections) {
    if (!collections.has(entry.name)) throw new BackupError('Backup payload is incomplete');
  }
  return { manifest, collections };
}

function canonicalKey(key: Record<string, unknown>): string {
  return serializeDocument(key);
}

export async function restoreBackupPayload(
  db: BackupDbLike,
  parsed: ParsedBackup,
  opts: { expectedBackupId?: string } = {},
): Promise<RestoreVerification> {
  if (opts.expectedBackupId && opts.expectedBackupId !== parsed.manifest.backupId) {
    throw new BackupError('Backup identifier mismatch');
  }
  const exceptions: string[] = [];
  const restoredCounts: Record<string, number> = {};
  let scopedDocuments = 0;
  let legacyUnscopedDocuments = 0;
  let invalidOwnershipDocuments = 0;

  for (const entry of parsed.manifest.collections) {
    const docs = parsed.collections.get(entry.name) ?? [];
    const collection = db.collection(entry.name);
    if (docs.length && typeof collection.insertMany !== 'function') {
      throw new BackupError('Target database does not support bulk restore');
    }

    const ids = new Set<string>();
    for (const doc of docs) {
      const id = serializeDocument(doc._id);
      if (ids.has(id)) exceptions.push(`${entry.name}: duplicate _id in payload`);
      ids.add(id);
      if (typeof doc.orgId === 'string' && doc.orgId.length > 0) scopedDocuments += 1;
      else if (doc.orgId === undefined || doc.orgId === null || doc.orgId === '') legacyUnscopedDocuments += 1;
      else invalidOwnershipDocuments += 1;
    }

    if (entry.name === 'orders') {
      const seenKeys = new Set<string>();
      for (const doc of docs) {
        if (typeof doc.idempotencyKey !== 'string' || !doc.idempotencyKey) continue;
        const key = `${String(doc.orgId ?? '')}:${doc.idempotencyKey}`;
        if (seenKeys.has(key)) exceptions.push('orders: duplicate idempotency key within a workspace');
        seenKeys.add(key);
      }
    }

    if (docs.length) {
      try {
        await collection.insertMany!(docs);
      } catch {
        exceptions.push(`${entry.name}: restore insert failed`);
        throw new BackupError(`Restore failed while writing ${entry.name}`);
      }
    }

    let actualCount = docs.length;
    try {
      actualCount = await collection.countDocuments({});
    } catch {
      exceptions.push(`${entry.name}: count verification unavailable`);
    }
    restoredCounts[entry.name] = actualCount;
    if (actualCount !== entry.count) {
      exceptions.push(`${entry.name}: expected ${entry.count} documents, found ${actualCount}`);
    }

    for (const index of entry.indexes) {
      if (index.name === '_id_' || typeof collection.createIndex !== 'function') continue;
      try {
        await collection.createIndex(index.key, { name: index.name, ...index.options });
      } catch {
        exceptions.push(`${entry.name}: could not recreate index ${index.name}`);
      }
    }
    for (const searchIndex of entry.searchIndexes) {
      if (typeof collection.createSearchIndex !== 'function') {
        exceptions.push(`${entry.name}: search index ${searchIndex.name} cannot be recreated here`);
        continue;
      }
      try {
        await collection.createSearchIndex({
          name: searchIndex.name,
          ...(searchIndex.type ? { type: searchIndex.type } : {}),
          ...(searchIndex.definition !== undefined ? { definition: searchIndex.definition } : {}),
        });
      } catch {
        exceptions.push(`${entry.name}: could not recreate search index ${searchIndex.name}`);
      }
    }

    if (entry.indexes.length || entry.searchIndexes.length) {
      const [actualIndexes, actualSearchIndexes] = await Promise.all([
        captureIndexes(collection),
        captureSearchIndexes(collection),
      ]);
      for (const index of entry.indexes) {
        const present = actualIndexes.some((actual) =>
          actual.name === index.name && canonicalKey(actual.key) === canonicalKey(index.key));
        if (!present) exceptions.push(`${entry.name}: index ${index.name} missing after restore`);
      }
      for (const searchIndex of entry.searchIndexes) {
        if (!actualSearchIndexes.some((actual) => actual.name === searchIndex.name)) {
          exceptions.push(`${entry.name}: search index ${searchIndex.name} missing after restore`);
        }
      }
    }
  }

  if (invalidOwnershipDocuments > 0) {
    exceptions.push(`${invalidOwnershipDocuments} documents have invalid ownership values`);
  }
  const restoredOutbox = await outboxCounts(db);
  for (const [status, expected] of Object.entries(parsed.manifest.outbox.countsByStatus)) {
    if ((restoredOutbox[status] ?? 0) !== expected) {
      exceptions.push(`outbox_events: expected ${expected} ${status} documents, found ${restoredOutbox[status] ?? 0}`);
    }
  }

  return {
    ok: exceptions.length === 0,
    backupId: parsed.manifest.backupId,
    restoredCounts,
    ownership: { scopedDocuments, legacyUnscopedDocuments, invalidOwnershipDocuments },
    exceptions,
  };
}

export function assertIsolatedTargetDatabase(target: string, opts: {
  confirmIsolated: boolean;
  sourceDatabase?: string;
  productionRecovery?: boolean;
}): void {
  const name = target.trim();
  if (!name || !/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new BackupError('Target database name is invalid');
  }
  if (opts.productionRecovery) {
    if (process.env.ALLOW_PRODUCTION_RESTORE !== '1') {
      throw new BackupError('Production restore requires ALLOW_PRODUCTION_RESTORE=1');
    }
    return;
  }
  if (!opts.confirmIsolated) {
    throw new BackupError('Restore requires --confirm-isolated-target');
  }
  if (opts.sourceDatabase && name === opts.sourceDatabase) {
    throw new BackupError('Refusing to restore over the source database');
  }
  const isolated = /(^|[_-])(test|rehearsal|drill|restore)([_-]|$)/i.test(name);
  if (!isolated) {
    throw new BackupError('Target database must be an explicitly isolated test/rehearsal namespace');
  }
}
