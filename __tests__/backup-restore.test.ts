/** @jest-environment node */
jest.unmock('mongodb');

import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import {
  assertIsolatedTargetDatabase,
  BACKUP_COLLECTIONS,
  BackupError,
  createBackupSnapshot,
  decryptBackupPayload,
  encryptBackupPayload,
  parseBackupKey,
  parseBackupPayload,
  restoreBackupPayload,
  serializeDocument,
} from '../lib/backup/backup';
import { planRetention, pruneBackupDirectory } from '../lib/backup/retention';

class FakeCollection {
  docs = new Map<string, Record<string, unknown>>();
  indexes: Array<Record<string, unknown>> = [{ name: '_id_', key: { _id: 1 } }];
  searchIndexes: Array<Record<string, unknown>> = [];

  add(doc: Record<string, unknown>): void {
    this.docs.set(serializeDocument(doc._id), doc);
  }

  find() {
    const docs = [...this.docs.values()];
    return { toArray: async () => docs };
  }

  async countDocuments(filter: { status?: string } = {}): Promise<number> {
    return [...this.docs.values()].filter((doc) => !filter.status || doc.status === filter.status).length;
  }

  listIndexes() {
    const indexes = this.indexes;
    return { toArray: async () => indexes };
  }

  async *listSearchIndexes(): AsyncIterable<Record<string, unknown>> {
    yield* this.searchIndexes;
  }

  async createIndex(keys: Record<string, unknown>, options: Record<string, unknown> = {}) {
    const name = typeof options.name === 'string' ? options.name : Object.entries(keys).map(([k, v]) => `${k}_${v}`).join('_');
    this.indexes = this.indexes.filter((idx) => idx.name !== name);
    this.indexes.push({ name, key: keys, ...options });
    return name;
  }

  async createSearchIndex(definition: Record<string, unknown>) {
    this.searchIndexes.push(definition);
    return String(definition.name);
  }

  async insertMany(docs: Record<string, unknown>[]) {
    for (const doc of docs) {
      const key = serializeDocument(doc._id);
      if (this.docs.has(key)) throw new Error('duplicate _id');
      this.docs.set(key, doc);
    }
    return { insertedCount: docs.length };
  }
}

class FakeDb {
  databaseName: string;
  private collections = new Map<string, FakeCollection>();
  constructor(databaseName = 'store_db') {
    this.databaseName = databaseName;
  }
  collection(name: string): FakeCollection {
    let col = this.collections.get(name);
    if (!col) {
      col = new FakeCollection();
      this.collections.set(name, col);
    }
    return col;
  }
}

const oid = (n: number) => new ObjectId(`507f1f77bcf86cd7994390${String(n).padStart(2, '0')}`);

function seededDb(): FakeDb {
  const db = new FakeDb();
  const orders = db.collection('orders') as unknown as FakeCollection;
  orders.add({
    _id: oid(1), orgId: 'org_a', idempotencyKey: 'order:00000001',
    date: '2026-11-25', createdAt: new Date('2026-11-25T00:00:00.000Z'),
    pricing: { finalMinor: 1000, discountMinor: 100, currency: 'INR' },
  });
  orders.add({ _id: oid(2), orgId: 'org_a', idempotencyKey: 'order:00000002', date: '2026-11-24' });
  orders.add({ _id: oid(3), date: '2026-11-23' }); // legacy unscoped
  const outbox = db.collection('outbox_events') as unknown as FakeCollection;
  outbox.add({ _id: oid(4), orgId: 'org_a', status: 'completed', type: 'order.created' });
  outbox.add({ _id: oid(5), orgId: 'org_a', status: 'pending', type: 'order.created' });
  const inventory = db.collection('inventory') as unknown as FakeCollection;
  inventory.add({ _id: oid(6), orgId: 'org_a', name: 'Rice', quantity: 10 });
  return db;
}

const TEST_COLLECTIONS = ['inventory', 'orders', 'outbox_events'];
const key = () => parseBackupKey(randomBytes(32).toString('base64'));

describe('backup snapshot and encrypted artifact', () => {
  test('canonical collection set excludes demo/reference/ephemeral state', () => {
    expect(BACKUP_COLLECTIONS).toContain('orders');
    expect(BACKUP_COLLECTIONS).toContain('outbox_events');
    expect(BACKUP_COLLECTIONS).not.toContain('demo_uci_dealers');
    expect(BACKUP_COLLECTIONS).not.toContain('reference_products');
    expect(BACKUP_COLLECTIONS).not.toContain('rate_limit_buckets');
    expect(BACKUP_COLLECTIONS).not.toContain('oauth_states');
  });

  test('creates a hashed snapshot and restores it to a disposable database', async () => {
    const source = seededDb();
    const orders = source.collection('orders') as unknown as FakeCollection;
    await orders.createIndex({ orgId: 1, date: -1, time: -1, _id: -1 }, { name: 'orders_feed' });
    await orders.createSearchIndex({ name: 'vec_idx_v3', type: 'vectorSearch', definition: { fields: [] } });

    const snapshot = await createBackupSnapshot(source as never, { collections: TEST_COLLECTIONS });
    expect(snapshot.manifest.totalDocuments).toBe(6);
    expect(snapshot.manifest.outbox.countsByStatus).toMatchObject({ completed: 1, pending: 1 });
    expect(snapshot.manifest.collections.find((c) => c.name === 'orders')?.indexes)
      .toContainEqual(expect.objectContaining({ name: 'orders_feed' }));
    // Regression: captured index keys must be plain numbers, not $numberInt wrappers.
    const ordersFeed = snapshot.manifest.collections.find((c) => c.name === 'orders')!.indexes
      .find((idx) => idx.name === 'orders_feed')!;
    expect(Object.values(ordersFeed.key).every((v) => typeof v === 'number')).toBe(true);

    const artifactKey = key();
    const artifact = encryptBackupPayload(snapshot.payload, { key: artifactKey, backupId: snapshot.manifest.backupId });
    expect(artifact.toString('utf8', 0, 10)).toBe('FPBACKUP1\n');
    expect(artifact.includes(Buffer.from('org_a'))).toBe(false);

    const decrypted = decryptBackupPayload(artifact, { key: artifactKey });
    expect(decrypted.backupId).toBe(snapshot.manifest.backupId);
    const parsed = parseBackupPayload(decrypted.payload);

    const target = new FakeDb('store_db_restore_test');
    const report = await restoreBackupPayload(target as never, parsed);
    expect(report.ok).toBe(true);
    expect(report.restoredCounts).toMatchObject({ inventory: 1, orders: 3, outbox_events: 2 });
    expect(report.ownership).toEqual({
      scopedDocuments: 5,
      legacyUnscopedDocuments: 1,
      invalidOwnershipDocuments: 0,
    });
    expect(report.exceptions).toEqual([]);
    const restoredOrders = target.collection('orders') as unknown as FakeCollection;
    expect(restoredOrders.indexes).toContainEqual(expect.objectContaining({ name: 'orders_feed' }));
    expect(restoredOrders.searchIndexes).toContainEqual(expect.objectContaining({ name: 'vec_idx_v3' }));
    const restoredDoc = [...restoredOrders.docs.values()].find((doc) => String(doc._id) === String(oid(1)));
    expect(restoredDoc?.createdAt).toBeInstanceOf(Date);
  });

  test('wrong key and tampered artifacts fail safely', async () => {
    const snapshot = await createBackupSnapshot(seededDb() as never, { collections: TEST_COLLECTIONS });
    const artifact = encryptBackupPayload(snapshot.payload, { key: key() });
    expect(() => decryptBackupPayload(artifact, { key: key() })).toThrow(BackupError);

    const tamperedCipher = Buffer.from(artifact);
    tamperedCipher[tamperedCipher.length - 1] ^= 0xff;
    const rightKey = key();
    const good = encryptBackupPayload(snapshot.payload, { key: rightKey });
    const tampered = Buffer.from(good);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => decryptBackupPayload(tampered, { key: rightKey })).toThrow(/corrupt or the encryption key is wrong/);
    expect(() => decryptBackupPayload(good.subarray(0, good.length - 10), { key: rightKey })).toThrow(BackupError);
  });

  test('payload corruption, truncation, and hash mismatch are detected before restore', async () => {
    const snapshot = await createBackupSnapshot(seededDb() as never, { collections: TEST_COLLECTIONS });
    const lines = snapshot.payload.split('\n');
    expect(() => parseBackupPayload(lines.slice(0, -3).join('\n'))).toThrow(BackupError);

    const tampered = snapshot.payload.replace('"org_a"', '"org_b"');
    expect(tampered).not.toBe(snapshot.payload);
    expect(() => parseBackupPayload(tampered)).toThrow(/hash verification/);
  });

  test('reconciliation flags invalid ownership and duplicate idempotency keys', async () => {
    const db = new FakeDb();
    const orders = db.collection('orders') as unknown as FakeCollection;
    orders.add({ _id: oid(21), orgId: 42, idempotencyKey: 'order:00000001' });
    orders.add({ _id: oid(22), orgId: 'org_a', idempotencyKey: 'order:00000009' });
    orders.add({ _id: oid(23), orgId: 'org_a', idempotencyKey: 'order:00000009' });
    const snapshot = await createBackupSnapshot(db as never, { collections: ['orders'] });
    const report = await restoreBackupPayload(new FakeDb('store_db_restore_test') as never, parseBackupPayload(snapshot.payload));
    expect(report.ok).toBe(false);
    expect(report.ownership.invalidOwnershipDocuments).toBe(1);
    expect(report.exceptions.join(' ')).toContain('duplicate idempotency key');
  });

  test('key parsing accepts base64 and hex but rejects short keys', () => {
    const raw = randomBytes(32);
    expect(parseBackupKey(raw.toString('base64'))).toHaveLength(32);
    expect(parseBackupKey(raw.toString('hex'))).toHaveLength(32);
    expect(() => parseBackupKey('too-short')).toThrow(BackupError);
    expect(() => parseBackupKey(undefined)).toThrow(BackupError);
  });
});

describe('restore target isolation', () => {
  afterEach(() => {
    delete process.env.ALLOW_PRODUCTION_RESTORE;
  });

  test('refuses the source database and non-isolated names', () => {
    expect(() => assertIsolatedTargetDatabase('store_db', {
      confirmIsolated: true, sourceDatabase: 'store_db',
    })).toThrow(/source database/);
    expect(() => assertIsolatedTargetDatabase('production_main', {
      confirmIsolated: true, sourceDatabase: 'store_db',
    })).toThrow(/isolated/);
    expect(() => assertIsolatedTargetDatabase('store_db_restore_test', {
      confirmIsolated: false, sourceDatabase: 'store_db',
    })).toThrow(/confirm-isolated-target/);
    expect(() => assertIsolatedTargetDatabase('store_db_restore_test', {
      confirmIsolated: true, sourceDatabase: 'store_db',
    })).not.toThrow();
  });

  test('production recovery requires the explicit environment gate', () => {
    expect(() => assertIsolatedTargetDatabase('store_db', { confirmIsolated: false, productionRecovery: true }))
      .toThrow(/ALLOW_PRODUCTION_RESTORE/);
    process.env.ALLOW_PRODUCTION_RESTORE = '1';
    expect(() => assertIsolatedTargetDatabase('store_db', { confirmIsolated: false, productionRecovery: true }))
      .not.toThrow();
  });
});

describe('retention planning', () => {
  const now = new Date('2026-12-25T00:00:00.000Z');
  const artifact = (name: string, daysAgo: number) => ({
    name,
    createdAt: new Date(now.getTime() - daysAgo * 86_400_000),
  });

  test('keeps daily, newest-per-week, newest-per-month and expires the rest', () => {
    const plan = planRetention([
      artifact('recent-a', 1),
      artifact('recent-b', 3),
      artifact('week-new', 20),
      artifact('week-old', 22),
      artifact('month-new', 60),
      artifact('month-old', 65),
      artifact('expired', 400),
    ], now);
    const kept = plan.keep.map((entry) => entry.name);
    expect(kept).toContain('recent-a');
    expect(kept).toContain('recent-b');
    expect(kept).toContain('week-new');
    expect(plan.delete.map((entry) => entry.name)).toContain('expired');
    expect(new Set(plan.keep.map((entry) => entry.reason))).toEqual(new Set(['daily', 'weekly', 'monthly']));
  });

  test('prune deletes only expired tool artifacts in the backup directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), `fp-backup-${randomUUID()}-`));
    try {
      const oldName = 'flowpilot-20250101T000000Z-deadbeef-0000-0000-0000-000000000000.fpbackup';
      const newName = 'flowpilot-20261224T000000Z-deadbeef-0000-0000-0000-000000000001.fpbackup';
      await writeFile(join(dir, oldName), 'old');
      await writeFile(join(dir, newName), 'new');
      await writeFile(join(dir, 'unrelated.txt'), 'keep me');
      const plan = await pruneBackupDirectory(dir, { now });
      expect(plan.delete.map((entry) => entry.name)).toContain(oldName);
      expect(await readdir(dir)).toEqual(expect.arrayContaining([newName, 'unrelated.txt']));
      expect(await readdir(dir)).not.toContain(oldName);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
