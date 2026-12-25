/** @jest-environment node */
jest.unmock('mongodb');
import {
  eraseSource,
  expireLegacyPrivateMemory,
  inspectSource,
  isSourceErased,
} from '../lib/ai/erasure';
import { toolPolicySnapshot } from '../lib/ai/governance';

type Doc = Record<string, any>;

function matches(doc: Doc, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
      if ('$in' in expected) return (expected.$in as unknown[]).some((v) => String(v) === String(actual));
      return false;
    }
    return String(actual) === String(expected);
  });
}

class FakeCollection {
  docs: Doc[] = [];
  constructor(seed: Doc[] = []) { this.docs = seed.map((d) => ({ ...d })); }
  apply(doc: Doc, update: Record<string, any>) {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$setOnInsert) for (const [k, v] of Object.entries(update.$setOnInsert)) if (!(k in doc)) doc[k] = v;
    if (update.$unset) for (const k of Object.keys(update.$unset)) delete doc[k];
    if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] ?? 0) + (v as number);
  }
  async findOne(filter: Record<string, any>) {
    return this.docs.find((d) => matches(d, filter)) ?? null;
  }
  find(filter: Record<string, any>) {
    let rows = this.docs.filter((d) => matches(d, filter));
    const cursor: any = {
      sort: () => cursor,
      limit: (n: number) => { rows = rows.slice(0, n); return cursor; },
      toArray: async () => rows,
    };
    return cursor;
  }
  async updateOne(filter: Record<string, any>, update: Record<string, any>, opts?: { upsert?: boolean }) {
    const doc = this.docs.find((d) => matches(d, filter));
    if (doc) { this.apply(doc, update); return { modifiedCount: 1 }; }
    if (opts?.upsert) {
      const created: Doc = { _id: `id-${this.docs.length + 1}`, ...(update.$setOnInsert ?? {}) };
      this.apply(created, update);
      this.docs.push(created);
      return { matchedCount: 0, upsertedCount: 1 };
    }
    return { matchedCount: 0 };
  }
  async updateMany(filter: Record<string, any>, update: Record<string, any>) {
    let modified = 0;
    for (const doc of this.docs.filter((d) => matches(d, filter))) {
      this.apply(doc, update);
      modified += 1;
    }
    return { modifiedCount: modified };
  }
  async deleteMany(filter: Record<string, any>) {
    const before = this.docs.length;
    this.docs = this.docs.filter((d) => !matches(d, filter));
    return { deletedCount: before - this.docs.length };
  }
  async countDocuments(filter: Record<string, any>) {
    return this.docs.filter((d) => matches(d, filter)).length;
  }
}

function seed() {
  const collections: Record<string, FakeCollection> = {
    semantic_memory: new FakeCollection([
      { _id: 'c1', orgId: 'org_a', kind: 'order', refId: 'order-1', title: 'Order', text: 'secret chunk', embedding: [0.1], contentHash: 'h1' },
      { _id: 'c2', orgId: 'org_a', kind: 'order', refId: 'order-1', title: 'Order', text: 'second chunk', embedding: [0.2], contentHash: 'h2' },
      { _id: 'c3', orgId: 'org_a', kind: 'order', refId: 'order-2', title: 'Order', text: 'keep me', embedding: [0.3], contentHash: 'h3' },
      { _id: 'c4', orgId: 'org_a', kind: 'order', refId: 'order-3', title: 'Legacy', text: 'old', embedding: [0.4], expiresAt: new Date('2030-01-01') },
    ]),
    ai_source_controls: new FakeCollection([]),
  };
  const db = {
    collection: (name: string) => {
      collections[name] ??= new FakeCollection();
      return collections[name];
    },
  } as never;
  return { collections, db };
}

test('erasure tombstones the source and deletes only its chunks', async () => {
  const { collections, db } = seed();
  const result = await eraseSource(db, {
    orgId: 'org_a', kind: 'order', refId: 'order-1', actorUserId: 'admin-1',
  });
  expect(result.chunksDeleted).toBe(2);
  expect(collections.semantic_memory.docs.map((d) => d._id)).toEqual(['c3', 'c4']);
  expect(await isSourceErased(db, 'org_a', 'order', 'order-1')).toBe(true);
  expect(await isSourceErased(db, 'org_a', 'order', 'order-2')).toBe(false);
  const control = collections.ai_source_controls.docs[0];
  expect(control).toMatchObject({ orgId: 'org_a', kind: 'order', refId: 'order-1', erasedBy: 'admin-1' });
  expect(control.erasedAt).toBeInstanceOf(Date);
});

test('inspecting an erased source returns the tombstone with no chunks', async () => {
  const { db } = seed();
  await eraseSource(db, { orgId: 'org_a', kind: 'order', refId: 'order-1', actorUserId: 'admin-1' });
  const inspected = await inspectSource(db, 'org_a', 'order', 'order-1');
  expect(inspected.erasedAt).toBeInstanceOf(Date);
  expect(inspected.chunks).toEqual([]);
});

test('inspecting a live source returns metadata without embeddings', async () => {
  const { db } = seed();
  const inspected = await inspectSource(db, 'org_a', 'order', 'order-2');
  expect(inspected.erasedAt).toBeNull();
  expect(inspected.chunks).toHaveLength(1);
  expect(inspected.chunks[0]).not.toHaveProperty('embedding');
  expect(inspected.chunks[0].snippet).toContain('keep me');
});

test('legacy private memory without expiry is expired in bulk', async () => {
  const { collections, db } = seed();
  const now = new Date('2026-11-25T00:00:00.000Z');
  const result = await expireLegacyPrivateMemory(db, 'org_a', now);
  expect(result.expired).toBe(3);
  expect(collections.semantic_memory.docs[2].expiresAt).toBe(now);
  expect(collections.semantic_memory.docs[3].expiresAt).toEqual(new Date('2030-01-01'));
});

test('tool policy snapshot records allowed and denied decisions per role', () => {
  expect(toolPolicySnapshot('viewer', ['orders_overview'])).toMatchObject({
    customer_profile: 'denied',
    scheme_analytics: 'denied',
    orders_overview: 'allowed',
  });
  expect(toolPolicySnapshot('finance', ['scheme_analytics'])).toMatchObject({
    customer_profile: 'allowed',
    scheme_analytics: 'allowed',
  });
  expect(toolPolicySnapshot('warehouse', [])).toMatchObject({
    scheme_analytics: 'denied',
    customer_profile: 'allowed',
  });
});
