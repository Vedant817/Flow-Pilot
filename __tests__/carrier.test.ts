/** @jest-environment node */
jest.unmock('mongodb');
import { validateDropoffAddress, validateParcel } from '../lib/carriers/address';
import { HttpCarrierProvider, ManualCarrierProvider, type CarrierProvider, type LabelRequest } from '../lib/carriers/provider';
import { applyStatusTransition } from '../lib/carriers/tracking';
import { applyTrackingEvent } from '../lib/carriers/events';
import { enqueueLabelJob, processCarrierJobs } from '../lib/carriers/jobs';
import { enqueueNotification, processNotificationJobs } from '../lib/notifications/jobs';

type Doc = Record<string, any>;

function matches(doc: Doc, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return (expected as any[]).some((f) => matches(doc, f));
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
  uniqueKeys: string[] = [];
  constructor(seed: Doc[] = [], uniqueKeys: string[] = []) {
    this.docs = seed.map((d) => ({ ...d }));
    this.uniqueKeys = uniqueKeys;
  }
  apply(doc: Doc, update: Record<string, any>) {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$unset) for (const k of Object.keys(update.$unset)) delete doc[k];
    if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] ?? 0) + (v as number);
  }
  async findOne(filter: Record<string, any>) {
    return this.docs.find((d) => matches(d, filter)) ?? null;
  }
  async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>, opts?: any) {
    let rows = this.docs.filter((d) => matches(d, filter));
    if (opts?.sort?.createdAt) rows = [...rows].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const doc = rows[0];
    if (!doc) return null;
    this.apply(doc, update);
    return doc;
  }
  async updateOne(filter: Record<string, any>, update: Record<string, any>) {
    const doc = this.docs.find((d) => matches(d, filter));
    if (!doc) return { modifiedCount: 0 };
    this.apply(doc, update);
    return { modifiedCount: 1 };
  }
  async insertOne(doc: Doc) {
    for (const field of this.uniqueKeys) {
      if (this.docs.some((d) => String(d[field]) === String(doc[field]))) {
        throw Object.assign(new Error('E11000 duplicate'), { code: 11000 });
      }
    }
    if (doc._id !== undefined && this.docs.some((d) => String(d._id) === String(doc._id))) {
      throw Object.assign(new Error('E11000 duplicate'), { code: 11000 });
    }
    this.docs.push({ ...doc });
    return { insertedId: doc._id ?? 'new' };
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

const VALID_ADDRESS = {
  name: 'Asha Rao', phone: '+91 98765 43210', line1: '12 MG Road',
  city: 'Pune', state: 'Maharashtra', postalCode: '411001', country: 'IN',
};

describe('delivery address and parcel validation', () => {
  test('normalizes a valid Indian address', () => {
    const address = validateDropoffAddress(VALID_ADDRESS);
    expect(address).toMatchObject({ name: 'Asha Rao', city: 'Pune', postalCode: '411001', country: 'IN' });
    expect(address.phone).toBe('+919876543210');
  });

  test('rejects missing recipient, bad phone and bad PIN', () => {
    expect(() => validateDropoffAddress({ ...VALID_ADDRESS, name: '' })).toThrow('recipient name');
    expect(() => validateDropoffAddress({ ...VALID_ADDRESS, phone: 'abc' })).toThrow('phone');
    expect(() => validateDropoffAddress({ ...VALID_ADDRESS, postalCode: '1234' })).toThrow('PIN');
    expect(() => validateDropoffAddress(null)).toThrow('delivery address');
  });

  test('validates parcel metadata bounds', () => {
    expect(validateParcel({ weightKg: 2.5, unitCount: 3 })).toEqual({ weightKg: 2.5, unitCount: 3 });
    expect(() => validateParcel({ weightKg: -1 })).toThrow('weight');
    expect(() => validateParcel({ unitCount: 0 })).toThrow('unit count');
  });
});

describe('carrier providers', () => {
  test('manual provider is deterministic per request key', async () => {
    const provider = new ManualCarrierProvider();
    const request: LabelRequest = { requestKey: 'label:abc', shipmentId: 's1', carrier: 'Manual', trackingNumber: 'TRK1' };
    const a = await provider.createLabel(request);
    const b = await provider.createLabel(request);
    expect(a.labelId).toBe(b.labelId);
    expect(a.labelId).toMatch(/^MANUAL-[0-9A-F]{16}$/);
  });

  test('HTTP provider sends the request key as an idempotency header', async () => {
    const seen: string[] = [];
    const fetchFn = (async (_url: string, init: any) => {
      seen.push(init.headers['idempotency-key']);
      return { ok: true, status: 200, json: async () => ({ labelId: 'LBL-1' }) };
    }) as never;
    const provider = new HttpCarrierProvider('https://carrier.example', 'key-1', fetchFn);
    const result = await provider.createLabel({
      requestKey: 'label:xyz', shipmentId: 's1', carrier: 'Fast', trackingNumber: 'TRK9',
    });
    expect(result.labelId).toBe('LBL-1');
    expect(seen).toEqual(['label:xyz']);
  });
});

describe('tracking status transitions', () => {
  test('forward progress applies and delivered is terminal', () => {
    expect(applyStatusTransition('shipped', 'out_for_delivery').applied).toBe(true);
    expect(applyStatusTransition('delivered', 'out_for_delivery')).toMatchObject({ applied: false, reason: 'already_delivered' });
  });

  test('out-of-order regressions are ignored', () => {
    expect(applyStatusTransition('out_for_delivery', 'shipped')).toMatchObject({ applied: false, reason: 'out_of_order_regression' });
    expect(applyStatusTransition('attempted', 'attempted')).toMatchObject({ applied: false });
  });

  test('exceptions apply but returns require an attempt/out-for-delivery state', () => {
    expect(applyStatusTransition('shipped', 'exception').applied).toBe(true);
    expect(applyStatusTransition('shipped', 'returned_to_sender').applied).toBe(false);
    expect(applyStatusTransition('attempted', 'returned_to_sender').applied).toBe(true);
  });
});

test('duplicate carrier webhooks are acked once and never re-apply', async () => {
  const collections = {
    shipments: new FakeCollection([{ _id: 'ship-1', orgId: 'org_a', status: 'shipped' }]),
    shipment_tracking_events: new FakeCollection([], ['webhookId']),
  };
  const db = makeDb(collections);
  const input = { orgId: 'org_a', shipmentId: 'ship-1', webhookId: 'wh-1', status: 'delivered' as const };

  const first = await applyTrackingEvent(db, input);
  expect(first.applied).toBe(true);
  expect(collections.shipments.docs[0].status).toBe('delivered');

  const second = await applyTrackingEvent(db, { ...input, status: 'shipped' });
  expect(second.duplicate).toBe(true);
  expect(collections.shipments.docs[0].status).toBe('delivered');
  expect(collections.shipment_tracking_events.docs).toHaveLength(1);
});

test('label job recovers from a timeout-after-success with the same label', async () => {
  const collections = {
    shipments: new FakeCollection([{
      _id: 'ship-1', orgId: 'org_a', carrier: 'Fast', trackingNumber: 'TRK1', status: 'label_created',
    }]),
    carrier_jobs: new FakeCollection([]),
  };
  const db = makeDb(collections);
  await enqueueLabelJob(db, { orgId: 'org_a', shipmentId: 'ship-1', requestKey: 'label:req-1' });

  const created = new Map<string, string>();
  let calls = 0;
  const flaky: CarrierProvider = {
    name: 'flaky',
    async createLabel(request) {
      calls += 1;
      if (!created.has(request.requestKey)) created.set(request.requestKey, `LBL-${created.size + 1}`);
      if (calls === 1) throw new Error('provider timeout after label creation');
      return { provider: 'flaky', labelId: created.get(request.requestKey)!, trackingNumber: request.trackingNumber };
    },
  };

  const now = new Date();
  const first = await processCarrierJobs(db, 'org_a', flaky, 5, now);
  expect(first.failed).toBe(1);
  expect(collections.shipments.docs[0].label).toBeUndefined();

  // Retry after backoff with the same request key reuses the created label.
  const job = collections.carrier_jobs.docs[0];
  job.availableAt = new Date(now.getTime() - 1000);
  const second = await processCarrierJobs(db, 'org_a', flaky, 5, now);
  expect(second.processed).toBe(1);
  expect(collections.shipments.docs[0].label.labelId).toBe('LBL-1');
  expect(collections.shipments.docs[0].status).toBe('shipped');
  expect(created.size).toBe(1);
});

test('notifications dedupe, respect opt-out, and retry transient failures', async () => {
  const collections = { notification_jobs: new FakeCollection([]) };
  const db = makeDb(collections);
  const t0 = new Date('2026-11-25T10:00:00.000Z');
  const base = { orgId: 'org_a', orderId: 'order-1', recipient: 'Buyer@Example.com', template: 'order_shipped' as const, now: t0 };

  await expect(enqueueNotification(db, { ...base, optedOut: true })).resolves.toEqual({ queued: false, reason: 'opted_out' });
  await expect(enqueueNotification(db, { ...base, shipmentId: 'ship-1' })).resolves.toEqual({ queued: true });
  await expect(enqueueNotification(db, { ...base, shipmentId: 'ship-1' })).resolves.toEqual({ queued: false, reason: 'duplicate' });
  expect(collections.notification_jobs.docs).toHaveLength(1);

  let sends = 0;
  const sender = {
    async send() {
      sends += 1;
      if (sends < 3) throw new Error('webhook down');
    },
  };
  expect(await processNotificationJobs(db, 'org_a', sender, 5, t0)).toEqual({ sent: 0, failed: 1 });
  collections.notification_jobs.docs[0].availableAt = new Date(t0.getTime() + 30_000);
  expect(await processNotificationJobs(db, 'org_a', sender, 5, new Date(t0.getTime() + 60_000))).toEqual({ sent: 0, failed: 1 });
  collections.notification_jobs.docs[0].availableAt = new Date(t0.getTime() + 90_000);
  expect(await processNotificationJobs(db, 'org_a', sender, 5, new Date(t0.getTime() + 120_000))).toEqual({ sent: 1, failed: 0 });
  expect(collections.notification_jobs.docs[0].status).toBe('sent');
  expect(collections.notification_jobs.docs[0].attempts).toBe(3);
});
