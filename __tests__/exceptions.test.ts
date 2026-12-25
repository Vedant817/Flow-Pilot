/** @jest-environment node */
jest.unmock('mongodb');
import {
  actOnException,
  ExceptionAccessError,
  listExceptions,
  queuesForRole,
  syncExceptions,
} from '../lib/exceptions/queue';
import { getOnboardingStatus } from '../lib/onboarding/status';

type Doc = Record<string, any>;

function matches(doc: Doc, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$in' in expected) return (expected.$in as unknown[]).some((v) => String(v) === String(actual));
      if ('$lte' in expected) return actual <= expected.$lte;
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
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
  }
  async findOne(filter: Record<string, any>) {
    return this.docs.find((d) => matches(d, filter)) ?? null;
  }
  find(filter: Record<string, any>) {
    let rows = this.docs.filter((d) => matches(d, filter));
    const cursor: any = {
      sort: (spec: Record<string, number>) => {
        rows = [...rows].sort((a, b) => {
          for (const [k, dir] of Object.entries(spec)) {
            const av = a[k] instanceof Date ? a[k].getTime() : String(a[k] ?? '');
            const bv = b[k] instanceof Date ? b[k].getTime() : String(b[k] ?? '');
            if (av < bv) return -dir;
            if (av > bv) return dir;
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
    if (doc) { this.apply(doc, update); return { matchedCount: 1 }; }
    if (opts?.upsert) {
      const created: Doc = { _id: `exc-${this.docs.length + 1}`, ...(update.$setOnInsert ?? {}) };
      this.apply(created, update);
      this.docs.push(created);
      return { matchedCount: 0, upsertedCount: 1 };
    }
    return { matchedCount: 0 };
  }
  async countDocuments(filter: Record<string, any>) {
    return this.docs.filter((d) => matches(d, filter)).length;
  }
}

function seed() {
  const now = new Date('2026-11-25T12:00:00.000Z');
  const collections: Record<string, FakeCollection> = {
    allocation_shortages: new FakeCollection([
      { _id: 'sh1', orgId: 'org_a', orderId: 'order-1', productId: 'p1', shortUnits: 60, reason: 'insufficient_available_stock', requestKey: 'alloc:1', updatedAt: new Date(now.getTime() - 3_600_000) },
    ]),
    promotion_schemes: new FakeCollection([
      { _id: 'scheme-1', orgId: 'org_a', code: 'LOYAL10', status: 'pending_approval', updatedAt: new Date(now.getTime() - 7_200_000) },
    ]),
    orders: new FakeCollection([
      { _id: 'order-1', orgId: 'org_a', status: 'pending fulfillment', date: '2026-11-20', time: '10:00', products: [{ productId: 'p1', quantity: 5 }] },
      { _id: 'order-2', orgId: 'org_a', status: 'pending fulfillment', date: '2026-11-24', products: [{ name: 'Legacy', quantity: 1 }] },
    ]),
    inventory: new FakeCollection([
      { _id: 'inv-1', orgId: 'org_a', name: 'Free Sample', price: 0, createdAt: new Date(now.getTime() - 86_400_000) },
    ]),
    scheme_issue_jobs: new FakeCollection([
      { _id: 'job-1', orgId: 'org_a', status: 'running', startedAt: new Date(now.getTime() - 3_600_000) },
    ]),
    outbox_events: new FakeCollection([
      { _id: 'evt-1', orgId: 'org_a', status: 'failed', type: 'order.created', updatedAt: new Date(now.getTime() - 3_600_000) },
    ]),
    shop_connections: new FakeCollection([
      { _id: 'conn-1', orgId: 'org_a', shopDomain: 'acme.myshopify.com', status: 'error', updatedAt: new Date(now.getTime() - 3_600_000) },
    ]),
    exceptions: new FakeCollection([]),
  };
  const db = {
    collection: (name: string) => {
      collections[name] ??= new FakeCollection();
      return collections[name];
    },
  } as never;
  return { collections, db, now };
}

test('role queue mapping is least-privilege', () => {
  expect(queuesForRole('warehouse')).toEqual(['warehouse']);
  expect(queuesForRole('inventory')).toEqual(['inventory']);
  expect(queuesForRole('finance')).toEqual(['finance']);
  expect(queuesForRole('admin')).toHaveLength(4);
  expect(queuesForRole('viewer')).toEqual([]);
});

test('derives role-scoped queues with severity, age and source links', async () => {
  const { db, now } = seed();

  const warehouse = await listExceptions(db, 'org_a', 'warehouse', { now });
  expect(warehouse.queues).toEqual(['warehouse']);
  expect(warehouse.items.map((i) => i.kind)).toEqual(['late_delivery', 'late_delivery']);
  expect(warehouse.items[0]).toMatchObject({ severity: 'high', sourcePath: '/orders/order-1/operations' });

  const inventory = await listExceptions(db, 'org_a', 'inventory', { now });
  const kinds = inventory.items.map((i) => i.kind).sort();
  expect(kinds).toEqual(['missing_sku_evidence', 'shortage', 'unpriced_sku']);
  const shortage = inventory.items.find((i) => i.kind === 'shortage')!;
  expect(shortage.severity).toBe('high');

  const finance = await listExceptions(db, 'org_a', 'finance', { now });
  expect(finance.items.map((i) => i.kind)).toEqual(['pending_approval']);

  const admin = await listExceptions(db, 'org_a', 'admin', { now });
  expect(admin.items.length).toBeGreaterThanOrEqual(7);
  expect(admin.items.map((i) => i.kind)).toContain('integration_conflict');

  await expect(listExceptions(db, 'org_a', 'viewer', { now })).rejects.toBeInstanceOf(ExceptionAccessError);
});

test('cleared sources auto-resolve open exceptions with history', async () => {
  const { collections, db, now } = seed();
  await syncExceptions(db, 'org_a', now);
  expect(collections.exceptions.docs.find((d) => d.kind === 'shortage')!.status).toBe('open');

  collections.allocation_shortages.docs = [];
  const result = await syncExceptions(db, 'org_a', now);
  expect(result.autoResolved).toBeGreaterThanOrEqual(1);
  const shortage = collections.exceptions.docs.find((d) => d.kind === 'shortage')!;
  expect(shortage.status).toBe('resolved');
  expect(shortage.resolutions.at(-1)).toMatchObject({ byUserId: 'system', action: 'auto_resolved' });
});

test('acknowledge assigns ownership; resolve requires a note; wrong queue is denied', async () => {
  const { collections, db, now } = seed();
  await syncExceptions(db, 'org_a', now);
  const late = collections.exceptions.docs.find((d) => d.kind === 'late_delivery')!;

  await expect(actOnException(db, 'org_a', { userId: 'fin-1', role: 'finance' }, { dedupeKey: late.dedupeKey, action: 'acknowledge' }))
    .rejects.toMatchObject({ status: 403 });

  await actOnException(db, 'org_a', { userId: 'wh-1', role: 'warehouse' }, { dedupeKey: late.dedupeKey, action: 'acknowledge' });
  expect(late.ownerUserId).toBe('wh-1');
  expect(late.status).toBe('acknowledged');

  await expect(actOnException(db, 'org_a', { userId: 'wh-1', role: 'warehouse' }, { dedupeKey: late.dedupeKey, action: 'resolve' }))
    .rejects.toMatchObject({ status: 400 });

  await actOnException(db, 'org_a', { userId: 'wh-2', role: 'warehouse' }, { dedupeKey: late.dedupeKey, action: 'resolve', note: 'Dispatched today' });
  expect(late.status).toBe('resolved');
  expect(late.resolutions.map((r: any) => r.action)).toEqual(['acknowledge', 'resolve']);
});

test('onboarding status reflects real workspace data', async () => {
  const empty = {
    collection: () => ({ countDocuments: async () => 0, findOne: async () => null }),
  } as never;
  const fresh = await getOnboardingStatus(empty, 'org_a');
  expect(fresh.ready).toBe(false);
  expect(fresh.steps.find((s) => s.id === 'catalog')!.done).toBe(false);

  const stocked = {
    collection: (name: string) => ({
      countDocuments: async () => (name === 'inventory' ? 12 : 3),
      findOne: async () => (name === 'shop_connections' ? { shopDomain: 'acme.myshopify.com' } : null),
    }),
  } as never;
  const ready = await getOnboardingStatus(stocked, 'org_a');
  expect(ready.steps.find((s) => s.id === 'catalog')!.done).toBe(true);
  expect(ready.steps.find((s) => s.id === 'shopify')!.done).toBe(true);
});
