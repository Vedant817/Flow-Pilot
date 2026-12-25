/** @jest-environment node */
jest.unmock('mongodb');
import {
  runIssuanceSlice,
  type IssuanceDb,
} from '../lib/promotions/issuance';
import { generateHoldoutCode, isHoldout } from '../lib/promotions/hash';

type Doc = Record<string, any>;

function matches(doc: Doc, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return (expected as any[]).some((f) => matches(doc, f));
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$in' in expected) return (expected.$in as unknown[]).some((v) => String(v) === String(actual));
      if ('$ne' in expected) return actual !== expected.$ne;
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
      if ('$gt' in expected) return String(actual) > String(expected.$gt);
      return false;
    }
    return String(actual) === String(expected);
  });
}

class FakeCollection {
  docs: Doc[] = [];
  failBulkWriteOnCall = -1;
  bulkCalls = 0;
  constructor(seed: Doc[] = []) { this.docs = seed.map((d) => ({ ...d })); }

  applyUpdate(doc: Doc, update: Record<string, any>) {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$unset) for (const k of Object.keys(update.$unset)) delete doc[k];
    if (update.$inc) {
      for (const [path, v] of Object.entries(update.$inc)) {
        const parts = path.split('.');
        let target: any = doc;
        for (const p of parts.slice(0, -1)) {
          target[p] ??= {};
          target = target[p];
        }
        const leaf = parts[parts.length - 1];
        target[leaf] = (target[leaf] ?? 0) + (v as number);
      }
    }
  }

  async findOne(filter: Record<string, any>) {
    return this.docs.find((d) => matches(d, filter)) ?? null;
  }

  find(filter: Record<string, any>) {
    let rows = this.docs.filter((d) => matches(d, filter));
    const cursor: any = {
      project: () => cursor,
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

  async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>) {
    const doc = this.docs.find((d) => matches(d, filter));
    if (!doc) return null;
    this.applyUpdate(doc, update);
    return doc;
  }

  async updateOne(filter: Record<string, any>, update: Record<string, any>) {
    const doc = this.docs.find((d) => matches(d, filter));
    if (!doc) return { matchedCount: 0 };
    this.applyUpdate(doc, update);
    return { matchedCount: 1 };
  }

  async bulkWrite(ops: any[]) {
    this.bulkCalls += 1;
    if (this.failBulkWriteOnCall === this.bulkCalls) throw new Error('injected bulk failure');
    let upserted = 0;
    for (const op of ops) {
      const { filter, update, upsert } = op.updateOne;
      const existing = this.docs.find((d) => matches(d, filter));
      if (existing) continue;
      if (!upsert) continue;
      this.docs.push({ _id: `coupon-${this.docs.length + 1}`, ...(update.$setOnInsert ?? {}) });
      upserted += 1;
    }
    return { upsertedCount: upserted };
  }

  async countDocuments(filter: Record<string, any>) {
    return this.docs.filter((d) => matches(d, filter)).length;
  }
}

const SCHEME_ID = 'scheme-1';
const EMAILS = ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com'];

function seed() {
  const collections: Record<string, FakeCollection> = {
    promotion_schemes: new FakeCollection([{
      _id: SCHEME_ID, orgId: 'org_a', status: 'active', code: 'LOYAL10',
      benefitType: 'percent', benefitValueMinor: 1000, maxDiscountMinor: null, setupFeeMinor: null,
      holdoutPercent: 40, maxSchemesPerCustomer: null,
      eligibility: { cohorts: ['active_tenured'], operator: 'OR', excludeEstimated: false, cadence: { toleranceMultiplier: 1.5 } },
      limits: { maxRedemptionsGlobal: null, validUntil: new Date('2027-01-01') },
      counters: { issued: 0, holdout: 0, redeemed: 0 },
      version: 3,
    }]),
    customer_signals: new FakeCollection(EMAILS.map((email) => ({
      orgId: 'org_a', emailNormalized: email, isActiveTenured: true, priceEstimated: false,
      isRegular: false, isSlipping: false, isDormantTenured: false, insufficientData: false,
      medianInterval: 30, recencyDays: 10, expectedInterval: 30,
    }))),
    coupons: new FakeCollection([]),
    scheme_issue_jobs: new FakeCollection([{
      _id: 'job-1', orgId: 'org_a', schemeId: SCHEME_ID, status: 'queued',
      totalEligible: 0, issued: 0, holdout: 0, failed: 0, startedBy: 'admin-1',
      checkpoint: { lastEmail: null, batches: [] },
    }]),
  };
  const db = {
    collection: (name: string) => {
      collections[name] ??= new FakeCollection();
      return collections[name];
    },
  } as unknown as IssuanceDb;
  return { collections, db };
}

test('runs in slices with a persisted checkpoint and exact counters', async () => {
  const { collections, db } = seed();

  const first = await runIssuanceSlice(db, 'job-1', { batchSize: 2, maxBatches: 1 });
  expect(first.status).toBe('running');
  expect(first.lastEmail).toBe('b@x.com');
  expect(first.issued + first.holdout).toBe(2);
  expect(collections.scheme_issue_jobs.docs[0].checkpoint.lastEmail).toBe('b@x.com');
  expect(collections.scheme_issue_jobs.docs[0].checkpoint.batches).toHaveLength(1);

  const second = await runIssuanceSlice(db, 'job-1', { batchSize: 2, maxBatches: 1 });
  expect(second.status).toBe('running');
  const third = await runIssuanceSlice(db, 'job-1', { batchSize: 2, maxBatches: 1 });
  expect(third.status).toBe('completed');

  const coupons = collections.coupons.docs;
  expect(coupons).toHaveLength(5);
  expect(new Set(coupons.map((c) => c.emailNormalized)).size).toBe(5);
  const scheme = collections.promotion_schemes.docs[0];
  expect(scheme.counters.issued + scheme.counters.holdout).toBe(5);
  expect(scheme.counters.issued).toBe(coupons.filter((c) => c.status === 'issued').length);
  expect(scheme.counters.holdout).toBe(coupons.filter((c) => c.status === 'holdout').length);
});

test('holdout codes are deterministic and collision-resistant per customer', () => {
  const codeA = generateHoldoutCode(SCHEME_ID, 'shared-prefix-a@x.com');
  const codeB = generateHoldoutCode(SCHEME_ID, 'shared-prefix-b@x.com');
  expect(codeA).not.toBe(codeB);
  expect(codeA).toMatch(/^HOLDOUT-[0-9A-F]{16}$/);
  expect(generateHoldoutCode(SCHEME_ID, 'shared-prefix-a@x.com')).toBe(codeA);
});

test('a crashed batch keeps counters and checkpoint consistent, then resumes cleanly', async () => {
  const { collections, db } = seed();
  collections.coupons.failBulkWriteOnCall = 2;

  await runIssuanceSlice(db, 'job-1', { batchSize: 2, maxBatches: 1 });
  await expect(runIssuanceSlice(db, 'job-1', { batchSize: 2, maxBatches: 1 })).rejects.toThrow('injected bulk failure');

  const job = collections.scheme_issue_jobs.docs[0];
  expect(job.status).toBe('failed');
  expect(job.checkpoint.lastEmail).toBe('b@x.com');
  expect(job.issued + job.holdout).toBe(2);
  expect(collections.promotion_schemes.docs[0].counters.issued + collections.promotion_schemes.docs[0].counters.holdout).toBe(2);
  expect(collections.coupons.docs).toHaveLength(2);

  collections.coupons.failBulkWriteOnCall = -1;
  const resumed = await runIssuanceSlice(db, 'job-1', { batchSize: 2, maxBatches: 4 });
  expect(resumed.status).toBe('completed');
  expect(collections.coupons.docs).toHaveLength(5);
  expect(collections.promotion_schemes.docs[0].counters.issued + collections.promotion_schemes.docs[0].counters.holdout).toBe(5);
});

test('cancelRequested stops at the next batch boundary without issuing more', async () => {
  const { collections, db } = seed();
  await runIssuanceSlice(db, 'job-1', { batchSize: 2, maxBatches: 1 });
  collections.scheme_issue_jobs.docs[0].cancelRequested = true;

  const result = await runIssuanceSlice(db, 'job-1', { batchSize: 2, maxBatches: 4 });
  expect(result.status).toBe('cancelled');
  expect(collections.coupons.docs).toHaveLength(2);
});

test('existing lifetime coupons are skipped, never duplicated', async () => {
  const { collections, db } = seed();
  collections.coupons.docs.push({
    _id: 'existing', orgId: 'org_a', schemeId: SCHEME_ID,
    emailNormalized: 'a@x.com', status: 'redeemed', code: 'LOYAL10-OLD',
  });
  schemeCounters(collections, 1, 0);

  const result = await runIssuanceSlice(db, 'job-1', { batchSize: 10, maxBatches: 2 });
  expect(result.status).toBe('completed');
  expect(collections.coupons.docs.filter((c) => c.emailNormalized === 'a@x.com')).toHaveLength(1);
  expect(collections.coupons.docs).toHaveLength(5);
});

function schemeCounters(collections: Record<string, FakeCollection>, issued: number, holdout: number) {
  collections.promotion_schemes.docs[0].counters.issued = issued;
  collections.promotion_schemes.docs[0].counters.holdout = holdout;
}

test('holdout assignment matches the deterministic scheme hash', async () => {
  const { collections, db } = seed();
  await runIssuanceSlice(db, 'job-1', { batchSize: 10, maxBatches: 2 });
  for (const coupon of collections.coupons.docs) {
    const expectedHoldout = isHoldout(SCHEME_ID, coupon.emailNormalized, 40);
    expect(coupon.status).toBe(expectedHoldout ? 'holdout' : 'issued');
    if (expectedHoldout) {
      expect(coupon.code).toBe(generateHoldoutCode(SCHEME_ID, coupon.emailNormalized));
    }
  }
});
