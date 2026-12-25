/** @jest-environment node */
jest.unmock('mongodb');
import { ObjectId } from 'mongodb';
import { NextRequest } from 'next/server';
import { POST } from '../app/api/actions/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

const inventoryId = '507f1f77bcf86cd799439011';
let inserted: any[];
let updated: any[];

function makeInventory(overrides: Record<string, unknown> = {}) {
  return {
    _id: new ObjectId(inventoryId),
    orgId: 'org_a',
    shopDomain: 'acme.myshopify.com',
    shopifyVariantId: 'v1',
    sku: 'TEE-BLU-M',
    title: 'Tee / Blue / M',
    lane: 'C_KILL',
    quantityOnHand: 200,
    costSource: 'csv',
    inrAtRisk: 70000,
    reasonLine: 'C-slow · 78 days since sale',
    snoozedUntil: null,
    ...overrides,
  };
}

function setupDb({
  plan = 'pro',
  item = makeInventory(),
  syncStatus = 'healthy',
  ageMinutes = 30,
} = {}) {
  inserted = [];
  updated = [];
  const chain: any = {
    sort: () => chain,
    limit: () => chain,
    toArray: async () => [item],
  };
  const db = {
    collection: (name: string) => {
      if (name === 'org_billing') {
        return { findOne: async () => ({ orgId: 'org_a', plan, status: plan === 'pro' ? 'active' : 'none' }) };
      }
      if (name === 'shop_connections') {
        return {
          findOne: async () => ({
            status: 'active',
            lastSyncStatus: syncStatus,
            lastSyncAt: new Date(Date.now() - ageMinutes * 60_000),
          }),
        };
      }
      if (name === 'flowpoint_inventory') {
        return {
          findOne: async (filter: any) =>
            String(filter._id) === inventoryId && filter.orgId === 'org_a' ? item : null,
          find: () => chain,
          updateOne: async (filter: any, update: any) => {
            updated.push({ filter, update });
            return { modifiedCount: 1 };
          },
        };
      }
      if (name === 'action_events') {
        return {
          countDocuments: async () => 0,
          insertOne: async (doc: any) => {
            inserted.push(doc);
            return { insertedId: new ObjectId('507f1f77bcf86cd799439099') };
          },
        };
      }
      throw new Error(`Unexpected collection ${name}`);
    },
  };
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db } });
}

const request = (body: unknown) =>
  new NextRequest('https://app.example/api/actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  jest.clearAllMocks();
  (requireCapability as jest.Mock).mockResolvedValue({
    orgId: 'org_a', userId: 'user-a', role: 'operator',
  });
});

test('denies unauthenticated callers before database access', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Unauthorized', 401));
  expect((await POST(request({ inventoryId, kind: 'deeplink_opened' }))).status).toBe(401);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('rejects the forbidden done action', async () => {
  setupDb();
  expect((await POST(request({ inventoryId, kind: 'done' }))).status).toBe(400);
  expect(inserted).toHaveLength(0);
});

test('snooze requires a real reason', async () => {
  setupDb();
  expect((await POST(request({ inventoryId, kind: 'snooze', snoozeReason: 'ok' }))).status).toBe(400);
});

test('free plan cannot Act', async () => {
  setupDb({ plan: 'free' });
  const response = await POST(request({ inventoryId, kind: 'deeplink_opened' }));
  expect(response.status).toBe(402);
  expect(inserted).toHaveLength(0);
});

test('missing cost blocks Act', async () => {
  setupDb({ item: makeInventory({ costSource: 'missing', inrAtRisk: null }) });
  const response = await POST(request({ inventoryId, kind: 'deeplink_opened' }));
  expect(response.status).toBe(422);
  expect((await response.json()).actBlockedReason).toBe('missing_cost');
});

test('stale data blocks Act', async () => {
  setupDb({ syncStatus: 'unhealthy', ageMinutes: 400 });
  const response = await POST(request({ inventoryId, kind: 'deeplink_opened' }));
  expect(response.status).toBe(422);
  expect((await response.json()).actBlockedReason).toBe('stale_data');
});

test('records a Pro deeplink Act with session-derived identity', async () => {
  setupDb();
  const response = await POST(request({
    inventoryId,
    kind: 'deeplink_opened',
    orgId: 'foreign-org',
    actorUserId: 'forged',
  }));
  expect(response.status).toBe(201);
  const body = await response.json();
  expect(body.inrActedOn).toBe(70000);
  expect(inserted[0]).toMatchObject({
    orgId: 'org_a',
    actorUserId: 'user-a',
    kind: 'deeplink_opened',
    inrActedOn: 70000,
  });
});

test('snooze records a zero-value event and persists the reason', async () => {
  setupDb();
  const response = await POST(request({
    inventoryId,
    kind: 'snooze',
    snoozeReason: 'waiting on supplier reply',
    snoozeDays: 7,
  }));
  expect(response.status).toBe(201);
  expect((await response.json()).inrActedOn).toBe(0);
  expect(inserted[0].kind).toBe('snooze');
  expect(updated[0].update.$set.snoozeReason).toBe('waiting on supplier reply');
  expect(new Date(updated[0].update.$set.snoozedUntil) > new Date()).toBe(true);
});

test('CSV export contains ops fields but no customer PII', async () => {
  setupDb();
  const response = await POST(request({
    inventoryId,
    kind: 'export_csv',
    exportScope: 'row',
  }));
  expect(response.status).toBe(201);
  const body = await response.json();
  const csv = Buffer.from(body.exportPayload.csvBase64, 'base64').toString('utf8');
  expect(csv).toContain('TEE-BLU-M');
  expect(csv).toContain('cost_value_exposed_inr');
  expect(csv).not.toMatch(/@|phone|email/i);
});
