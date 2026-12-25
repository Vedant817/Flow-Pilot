/** @jest-environment node */
jest.unmock('mongodb');

import { buildPrefixClauses, phoneKey, prefixRangeClause, searchKey } from '../lib/search/prefix';
import { Order } from '@/models/Order';
import { Inventory } from '@/models/Inventory';
import {
  CRITICAL_INDEXES,
  shouldApplyIndexesOnStartup,
  verifyQueryIndexes,
} from '../lib/db-indexes';
import { backfillSearchKeys } from '../lib/migrations/framework';
import type { Db } from 'mongodb';

describe('indexed prefix search helpers', () => {
  test('normalizes keys and builds bounded prefix ranges', () => {
    expect(searchKey('  Basmati   Rice ')).toBe('basmati rice');
    expect(searchKey(42)).toBe('');
    expect(phoneKey('+91 98765-43210')).toBe('919876543210');
    expect(prefixRangeClause('nameKey', 'bas')).toEqual({
      nameKey: { $gte: 'bas', $lt: 'bas\uffff' },
    });
    expect(prefixRangeClause('nameKey', '')).toBeNull();
    expect(buildPrefixClauses([
      { field: 'nameKey', prefix: searchKey('Bas') },
      { field: 'phoneKey', prefix: phoneKey('no digits') },
    ])).toEqual([{ nameKey: { $gte: 'bas', $lt: 'bas\uffff' } }]);
  });

  test('order and inventory models maintain normalized search keys on validate', async () => {
    const order = new Order({
      name: '  Asha   Verma ',
      phone: '+91 98765-43210',
      email: 'ASHA@Example.test',
      orgId: 'org_a',
      date: '2026-11-25',
      time: '10:00',
      products: [{ name: 'Rice', quantity: 1 }],
      status: 'pending fulfillment',
    });
    await order.validate();
    expect(order.nameKey).toBe('asha verma');
    expect(order.phoneKey).toBe('919876543210');
    expect(order.emailNormalized).toBe('asha@example.test');

    const item = new Inventory({
      orgId: 'org_a',
      name: 'Basmati  Rice',
      category: 'Grains',
      quantity: 10,
      price: 100,
      stock_alert_level: 2,
      warehouse_location: 'Pune WH-1',
    });
    await item.validate();
    expect(item.nameKey).toBe('basmati rice');
    expect(item.categoryKey).toBe('grains');
    expect(item.warehouseKey).toBe('pune wh-1');
  });
});

function fakeIndexDb(presentSpecs: Array<{ collection: string; key: Record<string, number> }>): Db {
  return {
    collection: (name: string) => ({
      listIndexes: () => ({
        toArray: async () => presentSpecs
          .filter((spec) => spec.collection === name)
          .map((spec) => ({ name: 'idx', key: spec.key })),
      }),
    }),
  } as unknown as Db;
}

describe('deployment-owned index verification', () => {
  test('startup application is opt-in only', () => {
    expect(shouldApplyIndexesOnStartup({ FLOWPILOT_APPLY_INDEXES: '1' })).toBe(true);
    expect(shouldApplyIndexesOnStartup({})).toBe(false);
    expect(shouldApplyIndexesOnStartup({ FLOWPILOT_APPLY_INDEXES: 'true' })).toBe(false);
  });

  test('verifyQueryIndexes reports missing critical indexes by spec', async () => {
    const partial = await verifyQueryIndexes(fakeIndexDb(CRITICAL_INDEXES.slice(0, 3)));
    expect(partial.present).toBe(false);
    expect(partial.total).toBe(CRITICAL_INDEXES.length);
    expect(partial.missing).toHaveLength(CRITICAL_INDEXES.length - 3);
    expect(partial.missing[0].collection).toBe(CRITICAL_INDEXES[3].collection);

    const full = await verifyQueryIndexes(fakeIndexDb(CRITICAL_INDEXES));
    expect(full).toMatchObject({ present: true, missing: [] });
  });
});

type Doc = Record<string, any>;

class FakeCollection {
  docs: Doc[];
  constructor(seed: Doc[] = []) {
    this.docs = seed.map((doc) => ({ ...doc }));
  }
  find(filter: Doc = {}) {
    let rows = this.docs.filter((doc) => {
      if (!filter._id) return true;
      const gt = filter._id.$gt;
      return gt === undefined || String(doc._id) > String(gt);
    });
    const cursor = {
      sort: (_spec: Doc) => {
        rows = [...rows].sort((a, b) => String(a._id).localeCompare(String(b._id)));
        return cursor;
      },
      limit: (n: number) => { rows = rows.slice(0, n); return cursor; },
      toArray: async () => rows,
    };
    return cursor;
  }
  async updateOne(filter: Doc, update: Doc): Promise<unknown> {
    const doc = this.docs.find((candidate) => String(candidate._id) === String(filter._id));
    if (doc) Object.assign(doc, update.$set ?? {});
    return { modifiedCount: doc ? 1 : 0 };
  }
}

describe('search-key backfill', () => {
  test('fills only missing/stale keys in batches and is idempotent', async () => {
    const orders = new FakeCollection([
      { _id: 'o1', name: 'Asha Verma', phone: '+91 90000-00001', email: 'ASHA@Example.test' },
      { _id: 'o2', name: 'Bala', phone: '', email: 'bala@example.test', emailNormalized: 'bala@example.test' },
      { _id: 'o3', name: 'Chetan', phone: '123', nameKey: 'stale', phoneKey: '999' },
    ]);
    const inventory = new FakeCollection([
      { _id: 'i1', name: 'Basmati Rice', category: 'Grains', warehouse_location: 'Pune WH' },
      { _id: 'i2', name: 'Sugar', category: 'Sweeteners', warehouse_location: 'Delhi', nameKey: 'sugar', categoryKey: 'sweeteners', warehouseKey: 'delhi' },
    ]);
    const db = {
      collection: (name: string) => (name === 'orders' ? orders : inventory),
    };

    const first = await backfillSearchKeys(db as never, { batchSize: 2 });
    expect(first.orders).toEqual({ scanned: 3, updated: 3 });
    expect(first.inventory).toEqual({ scanned: 2, updated: 1 });
    expect(orders.docs[0]).toMatchObject({
      nameKey: 'asha verma', phoneKey: '919000000001', emailNormalized: 'asha@example.test',
    });
    expect(orders.docs[2].nameKey).toBe('chetan');
    expect(inventory.docs[0]).toMatchObject({ nameKey: 'basmati rice', categoryKey: 'grains', warehouseKey: 'pune wh' });

    const second = await backfillSearchKeys(db as never, { batchSize: 2 });
    expect(second.orders.updated).toBe(0);
    expect(second.inventory.updated).toBe(0);
  });
});
