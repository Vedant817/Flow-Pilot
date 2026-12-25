/** @jest-environment node */
jest.unmock('mongodb');
import { ObjectId } from 'mongodb';
import { NextRequest } from 'next/server';
import { GET as getSku } from '../app/api/scoreboard/[inventoryId]/route';
import { POST as disconnect } from '../app/api/shopify/disconnect/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

const ID = '507f1f77bcf86cd799439011';

function setupDb({ plan = 'free', doc = null as any, active = null as any } = {}) {
  const updates: any[] = [];
  const db = {
    collection: (name: string) => {
      if (name === 'flowpoint_inventory') return { findOne: async () => doc };
      if (name === 'org_billing') return { findOne: async () => ({ orgId: 'org_a', plan, status: plan === 'pro' ? 'active' : 'none' }) };
      if (name === 'shop_connections') {
        return {
          findOne: async (filter: any) => filter.orgId === 'org_a' ? active : null,
          updateOne: async (filter: any, update: any) => { updates.push({ filter, update }); return { modifiedCount: 1 }; },
        };
      }
      throw new Error(`Unexpected collection ${name}`);
    },
  };
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db } });
  return { updates };
}

const skuDoc = {
  _id: new ObjectId(ID),
  orgId: 'org_a',
  shopDomain: 'acme.myshopify.com',
  shopifyProductId: '1234567890',
  shopifyVariantId: '1001',
  sku: 'TEE-BLU-M',
  title: 'Tee',
  lane: 'C_KILL',
  abcClass: 'C',
  quantityOnHand: 200,
  priceInr: 999,
  unitCostInr: 350,
  costSource: 'csv',
  inrAtRisk: 70000,
  ageDays: 78,
  velocityScore: 2.1,
  turnoverRatio: 0.1,
  demandTrend: 'stable',
  seasonalPattern: false,
  daysOfCover: 95,
  rankScore: 0.9,
  snoozedUntil: null,
};

const skuRequest = () => new NextRequest(`https://app.example/api/scoreboard/${ID}`);
const skuParams = { params: Promise.resolve({ inventoryId: ID }) };

beforeEach(() => {
  jest.clearAllMocks();
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'user-a', role: 'admin' });
});

test('SKU route denies unauthenticated callers before database access', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Unauthorized', 401));
  expect((await getSku(skuRequest(), skuParams)).status).toBe(401);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('SKU route scopes to the organization and strips Act fields on Free', async () => {
  const filters: any[] = [];
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db: { collection: (name: string) => {
    if (name === 'flowpoint_inventory') return { findOne: async (filter: any) => { filters.push(filter); return filter.orgId === 'org_a' ? skuDoc : null; } };
    if (name === 'org_billing') return { findOne: async () => ({ plan: 'free', status: 'none' }) };
    if (name === 'shop_connections') return { findOne: async () => ({ shopDomain: 'acme.myshopify.com', status: 'active', lastSyncStatus: 'healthy', lastSyncAt: new Date() }) };
    throw new Error(name);
  } } } });
  const body = await (await getSku(skuRequest(), skuParams)).json();
  expect(filters[0].orgId).toBe('org_a');
  expect(body.plan).toBe('free');
  expect(body.row.adminDeepLink).toBeUndefined();
  expect(body.row.reasonLine).toContain('C-slow');
});

test('SKU route exposes the deep link on Pro', async () => {
  setupDb({ plan: 'pro', doc: skuDoc, active: { shopDomain: 'acme.myshopify.com', status: 'active', lastSyncStatus: 'healthy', lastSyncAt: new Date() } });
  const body = await (await getSku(skuRequest(), skuParams)).json();
  expect(body.row.adminDeepLink).toBe('https://admin.shopify.com/store/acme/products/1234567890');
});

test('disconnect revokes the workspace shop token', async () => {
  const { updates } = setupDb({ active: { orgId: 'org_a', shopDomain: 'acme.myshopify.com', status: 'active' } });
  const response = await disconnect(new NextRequest('https://app.example/api/shopify/disconnect', { method: 'POST' }));
  expect(response.status).toBe(200);
  expect(updates[0].filter).toEqual({ shopDomain: 'acme.myshopify.com' });
  expect(updates[0].update.$set).toMatchObject({ status: 'uninstalled', accessTokenEnc: 'revoked' });
});

test('disconnect returns 404 when no shop is connected', async () => {
  setupDb({ active: null });
  expect((await disconnect(new NextRequest('https://app.example/api/shopify/disconnect', { method: 'POST' }))).status).toBe(404);
});
