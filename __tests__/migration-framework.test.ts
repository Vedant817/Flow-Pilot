/** @jest-environment node */
jest.unmock('mongodb');
import { ObjectId } from 'mongodb';
import {
  backfillCanonicalSkuIds,
  createMigrationRun,
  planWorkspaceMove,
  rollbackStagedWorkspaceMove,
  runStagedWorkspaceMove,
} from '../lib/migrations/framework';
import { TENANT_COLLECTIONS } from '../lib/migrations/workspace';

type Doc = Record<string, any>;

function matches(doc: Doc, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return (expected as any[]).some((f) => matches(doc, f));
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date) && !(expected instanceof ObjectId)) {
      if ('$in' in expected) return (expected.$in as unknown[]).some((v) => String(v) === String(actual));
      if ('$ne' in expected) return actual !== expected.$ne;
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
      if ('$gt' in expected) return String(actual) > String(expected.$gt);
      if ('$gte' in expected) return String(actual) >= String(expected.$gte);
      return false;
    }
    return String(actual) === String(expected);
  });
}

function setPath(doc: Doc, path: string, value: unknown) {
  const parts = path.split('.');
  let target: any = doc;
  for (const part of parts.slice(0, -1)) {
    if (typeof target[part] !== 'object' || target[part] === null) target[part] = {};
    target = target[part];
  }
  target[parts[parts.length - 1]] = value;
}

class FakeCollection {
  docs: Doc[] = [];
  failUpdateManyOnCall = -1;
  updateManyCalls = 0;
  constructor(seed: Doc[] = []) { this.docs = seed.map((d) => ({ ...d })); }

  applyUpdate(doc: Doc, update: Record<string, any>) {
    if (update.$set) for (const [k, v] of Object.entries(update.$set)) setPath(doc, k, v);
    if (update.$unset) for (const k of Object.keys(update.$unset)) {
      const parts = k.split('.');
      let t: any = doc;
      for (const p of parts.slice(0, -1)) t = t?.[p];
      if (t) delete t[parts[parts.length - 1]];
    }
  }

  async findOne(filter: Record<string, any>) {
    return this.docs.find((d) => matches(d, filter)) ?? null;
  }

  async countDocuments(filter: Record<string, any>) {
    return this.docs.filter((d) => matches(d, filter)).length;
  }

  find(filter: Record<string, any>) {
    let rows = this.docs.filter((d) => matches(d, filter));
    const cursor: any = {
      sort: (spec: Record<string, number>) => {
        rows = [...rows].sort((a, b) => {
          for (const [k, dir] of Object.entries(spec)) {
            if (String(a[k]) < String(b[k])) return -dir;
            if (String(a[k]) > String(b[k])) return dir;
          }
          return 0;
        });
        return cursor;
      },
      limit: (n: number) => { rows = rows.slice(0, n); return cursor; },
      toArray: async () => rows,
    };
    return cursor;
  }

  async updateOne(filter: Record<string, any>, update: Record<string, any>, opts?: { upsert?: boolean }) {
    const doc = this.docs.find((d) => matches(d, filter));
    if (doc) { this.applyUpdate(doc, update); return { matchedCount: 1 }; }
    if (opts?.upsert) {
      const created: Doc = { _id: new ObjectId(), ...Object.fromEntries(Object.entries(filter).filter(([, v]) => v === null || typeof v !== 'object')) };
      this.applyUpdate(created, update);
      this.docs.push(created);
      return { matchedCount: 0, upsertedCount: 1 };
    }
    return { matchedCount: 0 };
  }

  async updateMany(filter: Record<string, any>, update: Record<string, any>) {
    this.updateManyCalls += 1;
    if (this.failUpdateManyOnCall === this.updateManyCalls) throw new Error('injected write failure');
    let modified = 0;
    for (const doc of this.docs.filter((d) => matches(d, filter))) {
      this.applyUpdate(doc, update);
      modified += 1;
    }
    return { modifiedCount: modified };
  }

  async deleteMany(filter: Record<string, any>) {
    const before = this.docs.length;
    this.docs = this.docs.filter((d) => !matches(d, filter));
    return { deletedCount: before - this.docs.length };
  }

  async insertOne(doc: Doc) {
    const _id = doc._id ?? new ObjectId().toString();
    this.docs.push({ ...doc, _id });
    return { insertedId: _id };
  }
}

function makeDb(collections: Record<string, FakeCollection>) {
  return {
    collection: (name: string) => {
      collections[name] ??= new FakeCollection();
      return collections[name];
    },
  } as never;
}

const oid = (n: number) => new ObjectId(String(n).padStart(24, '0'));

function seedMove() {
  const collections: Record<string, FakeCollection> = {
    orders: new FakeCollection([1, 2, 3, 4, 5].map((n) => ({ _id: oid(n), orgId: 'source', total: n * 100 }))),
    semantic_memory: new FakeCollection([{ _id: oid(90), orgId: 'source', text: 'derived' }]),
    inventory: new FakeCollection([{ _id: oid(91), orgId: 'source', name: 'Rice' }]),
  };
  return collections;
}

const moveSpec = { kind: 'workspace-move' as const, sourceOrgId: 'source', targetOrgId: 'target', sourceVersion: 'v1', targetVersion: 'v2' };

test('dry-run plan is repeatable and never mutates tenant documents', async () => {
  const collections = seedMove();
  const db = makeDb(collections);
  const runId = await createMigrationRun(db, moveSpec);

  const first = await planWorkspaceMove(db, runId);
  const second = await planWorkspaceMove(db, runId);

  expect(first.total).toBe(7);
  expect(first.hash).toBe(second.hash);
  expect(collections.orders.docs.every((d) => d.orgId === 'source')).toBe(true);
  expect(collections.semantic_memory.docs).toHaveLength(1);
});

test('plan reports blockers for encrypted credentials and occupied targets', async () => {
  const collections = seedMove();
  collections.integration_credentials = new FakeCollection([{ _id: oid(7), orgId: 'source', blob: 'secret' }]);
  collections.orders.docs.push({ _id: oid(8), orgId: 'target', total: 1 });
  const db = makeDb(collections);
  const runId = await createMigrationRun(db, moveSpec);
  const plan = await planWorkspaceMove(db, runId);
  expect(plan.blockers.join(' ')).toContain('reconnected');
  expect(plan.collisions).toContain('orders');
});

test('staged move progresses in batches, rebuilds derived rows and completes', async () => {
  const collections = seedMove();
  const db = makeDb(collections);
  const runId = await createMigrationRun(db, moveSpec);

  const result = await runStagedWorkspaceMove(db, runId, { batchSize: 2 });

  expect(result.status).toBe('completed');
  expect(result.processed).toBe(7);
  expect(collections.orders.docs.every((d) => d.orgId === 'target' && !('migrationRunId' in d))).toBe(true);
  expect(collections.inventory.docs[0].orgId).toBe('target');
  // Derived rows are deleted from the source, not relabeled.
  expect(collections.semantic_memory.docs).toHaveLength(0);
});

test('interruption preserves the checkpoint and resume finishes without duplicates', async () => {
  const collections = seedMove();
  const db = makeDb(collections);
  const runId = await createMigrationRun(db, moveSpec);
  collections.orders.failUpdateManyOnCall = 2;

  await expect(runStagedWorkspaceMove(db, runId, { batchSize: 2 })).rejects.toThrow('injected write failure');
  const failedRun = collections.migration_runs.docs[0];
  expect(failedRun.status).toBe('failed');
  expect(failedRun.checkpoint.processed.orders).toBe(2);

  collections.orders.failUpdateManyOnCall = -1;
  const resumed = await runStagedWorkspaceMove(db, runId, { batchSize: 2 });
  expect(resumed.status).toBe('completed');
  expect(collections.orders.docs).toHaveLength(5);
  expect(collections.orders.docs.every((d) => d.orgId === 'target')).toBe(true);
});

test('target collision aborts before overwriting the colliding document', async () => {
  const collections = seedMove();
  collections.orders.docs.push({ _id: oid(3), orgId: 'target', total: 999 });
  const db = makeDb(collections);
  const runId = await createMigrationRun(db, moveSpec);

  await expect(runStagedWorkspaceMove(db, runId, { batchSize: 10 })).rejects.toThrow('Target collision');
  const sourceThird = collections.orders.docs.filter((d) => String(d._id) === String(oid(3)));
  expect(sourceThird).toHaveLength(2);
  expect(sourceThird.find((d) => d.orgId === 'target')!.total).toBe(999);
});

test('rollback restores stamped documents to the source workspace', async () => {
  const collections = seedMove();
  const db = makeDb(collections);
  const runId = await createMigrationRun(db, moveSpec);
  collections.orders.failUpdateManyOnCall = 2;
  await expect(runStagedWorkspaceMove(db, runId, { batchSize: 2 })).rejects.toThrow();

  const rolled = await rollbackStagedWorkspaceMove(db, runId);
  expect(rolled.restored).toBeGreaterThan(0);
  expect(collections.orders.docs.filter((d) => d.orgId === 'target')).toHaveLength(0);
  expect(collections.migration_runs.docs[0].status).toBe('rolled-back');
});

test('SKU backfill matches only unique tenant names and never touches prices', async () => {
  const collections: Record<string, FakeCollection> = {
    inventory: new FakeCollection([
      { _id: oid(11), orgId: 'org_a', name: 'Basmati Rice', nameKey: 'basmati rice' },
      { _id: oid(12), orgId: 'org_a', name: 'Sugar', nameKey: 'sugar' },
      { _id: oid(13), orgId: 'org_a', name: 'Sugar', nameKey: 'sugar' },
      { _id: oid(14), orgId: 'org_b', name: 'Wheat', nameKey: 'wheat' },
    ]),
    orders: new FakeCollection([
      {
        _id: oid(21), orgId: 'org_a', date: '2026-11-20', time: '10:30',
        products: [
          { name: 'Basmati Rice', quantity: 5, price: 1200 },
          { name: 'Sugar', quantity: 2, price: 45 },
          { name: 'Wheat', quantity: 1, price: 60 },
        ],
      },
      {
        _id: oid(22), orgId: 'org_a', date: '2026-02-30', time: '25:00',
        products: [{ name: 'Basmati Rice', quantity: 1, price: 1200 }],
      },
    ]),
  };
  const db = makeDb(collections);

  const result = await backfillCanonicalSkuIds(db, 'org_a');

  expect(result.matched).toBe(2);
  const first = collections.orders.docs[0];
  expect(String(first.products[0].productId)).toBe(String(oid(11)));
  expect(first.products[0].price).toBe(1200);
  expect(first.products[1].productId).toBeUndefined();
  expect(first.products[2].productId).toBeUndefined();
  expect(result.exceptions.map((e) => e.reason)).toEqual(
    expect.arrayContaining([
      expect.stringContaining('Ambiguous'),
      expect.stringContaining('No catalog item'),
      expect.stringContaining('Asia/Kolkata'),
    ]),
  );
  // Cross-tenant catalog rows are never used.
  expect(first.products[2].productId).toBeUndefined();
});

test('every tenant collection in the move list is covered by the plan', async () => {
  const collections = seedMove();
  const db = makeDb(collections);
  const runId = await createMigrationRun(db, moveSpec);
  const plan = await planWorkspaceMove(db, runId);
  expect(Object.keys(plan.counts).sort()).toEqual([...TENANT_COLLECTIONS].sort());
});
