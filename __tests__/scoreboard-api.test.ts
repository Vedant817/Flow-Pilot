/** @jest-environment node */
jest.unmock('mongodb');
import { ObjectId } from 'mongodb';
import { NextRequest } from 'next/server';
import { GET } from '../app/api/scoreboard/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

const oid = (hex: string) => new ObjectId(hex.padEnd(24, '0').slice(0, 24));

function makeInventory(overrides: Record<string, unknown> = {}) {
  return [
    {
      _id: oid('1'),
      orgId: 'org_a',
      shopDomain: 'acme.myshopify.com',
      shopifyProductId: '1234567890',
      sku: 'TEE-BLU-M',
      title: 'Tee / Blue / M',
      lane: 'C_KILL',
      abcClass: 'C',
      quantityOnHand: 200,
      priceInr: 999,
      unitCostInr: 350,
      costSource: 'csv',
      inrAtRisk: 70000,
      ageDays: 78,
      velocityScore: 2.1,
      daysOfCover: 95,
      rankScore: 0.91,
      snoozedUntil: null,
      ...overrides,
    },
    {
      _id: oid('2'),
      orgId: 'org_a',
      shopDomain: 'acme.myshopify.com',
      shopifyProductId: '222',
      sku: 'A-MOVER',
      title: 'A mover',
      lane: 'A_PROTECT',
      abcClass: 'A',
      quantityOnHand: 10,
      priceInr: 500,
      unitCostInr: 100,
      costSource: 'shopify',
      inrAtRisk: 1200,
      ageDays: 3,
      velocityScore: 120,
      daysOfCover: 2,
      rankScore: 0.8,
      snoozedUntil: null,
    },
  ];
}

const findFilters: Record<string, unknown>[] = [];

function setupDb({
  plan = 'free',
  rows = makeInventory(),
  lastSync = 'healthy',
  lastSyncAt = new Date(Date.now() - 42 * 60_000),
}: {
  plan?: string;
  rows?: any[];
  lastSync?: string;
  lastSyncAt?: Date;
} = {}) {
  const db = {
    collection: (name: string) => {
      if (name === 'org_billing') {
        return { findOne: async () => ({ orgId: 'org_a', plan, status: plan === 'pro' ? 'active' : 'none' }) };
      }
      if (name === 'shop_connections') {
        return {
          findOne: async () => ({
            orgId: 'org_a',
            shopDomain: 'acme.myshopify.com',
            status: 'active',
            lastSyncStatus: lastSync,
            lastSyncAt,
          }),
        };
      }
      if (name === 'flowpoint_inventory') {
        return {
          find: (filter: Record<string, unknown>) => {
            findFilters.push(filter);
            let matching = rows.filter((row) => {
              if (filter.orgId !== row.orgId) return false;
              const lane = filter.lane as string | { $in: string[] } | undefined;
              if (typeof lane === 'string' && lane !== 'ALL' && row.lane !== lane) return false;
              if (lane && typeof lane === 'object' && !lane.$in.includes(row.lane as string)) return false;
              return true;
            });
            const chain = {
              sort: () => chain,
              limit: (n: number) => {
                matching = matching.slice(0, n);
                return chain;
              },
              toArray: async () => matching,
            };
            return chain;
          },
          aggregate: () => ({
            toArray: async () => [{
              _id: null,
              protect: rows.filter((r) => r.lane === 'A_PROTECT').reduce((s, r) => s + (r.inrAtRisk ?? 0), 0),
              kill: rows.filter((r) => r.lane === 'C_KILL').reduce((s, r) => s + (r.inrAtRisk ?? 0), 0),
              missing: rows.filter((r) => r.costSource === 'missing').length,
            }],
          }),
        };
      }
      throw new Error(`Unexpected collection ${name}`);
    },
  };
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db } });
}

const request = (query = '') =>
  new NextRequest(`https://app.example/api/scoreboard${query}`);

beforeEach(() => {
  jest.clearAllMocks();
  findFilters.length = 0;
  (requireCapability as jest.Mock).mockResolvedValue({
    orgId: 'org_a', userId: 'user-a', role: 'operator',
  });
});

test('denies unauthenticated callers before touching the database', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Unauthorized', 401));
  const response = await GET(request());
  expect(response.status).toBe(401);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('free plan caps rows, hides B_WATCH and strips Act fields', async () => {
  setupDb({ rows: makeInventory() });
  const response = await GET(request());
  const body = await response.json();
  expect(body.plan).toBe('free');
  expect(body.rows.length).toBeLessThanOrEqual(10);
  expect(body.rows.every((r: any) => !('adminDeepLink' in r))).toBe(true);
  expect(body.rows.map((r: any) => r.lane)).not.toContain('B_WATCH');
  expect(findFilters.every((f) => f.orgId === 'org_a')).toBe(true);
  expect(body.totals.inrAtRiskKill).toBe(70000);
});

test('pro plan exposes the Shopify Admin deep link', async () => {
  setupDb({ plan: 'pro' });
  const body = await (await GET(request())).json();
  expect(body.plan).toBe('pro');
  expect(body.rows[0].adminDeepLink).toBe(
    'https://admin.shopify.com/store/acme/products/1234567890'
  );
});

test('missing cost blocks Act with an explicit reason', async () => {
  setupDb({
    rows: [{ ...makeInventory()[0], costSource: 'missing', unitCostInr: null, inrAtRisk: null }],
  });
  const body = await (await GET(request())).json();
  expect(body.rows[0].actBlockedReason).toBe('missing_cost');
  expect(body.rows[0].reasonLine).toContain('Cost missing');
});

test('stale data disables recommendations', async () => {
  setupDb({
    plan: 'pro',
    lastSync: 'unhealthy',
    lastSyncAt: new Date(Date.now() - 400 * 60_000),
  });
  const body = await (await GET(request())).json();
  expect(body.recommendationsActive).toBe(false);
  expect(body.freshnessColor).toBe('red');
  expect(body.rows[0].actBlockedReason).toBe('stale_data');
});

test('returns an opaque cursor when more rows exist', async () => {
  setupDb({ plan: 'pro', rows: makeInventory() });
  const body = await (await GET(request('?limit=1'))).json();
  expect(body.rows).toHaveLength(1);
  expect(typeof body.nextCursor).toBe('string');
});
