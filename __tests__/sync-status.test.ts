/** @jest-environment node */
import { NextRequest } from 'next/server';
import { GET } from '../app/api/sync/status/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

function setupDb({ connection = {
  orgId: 'org_a',
  shopDomain: 'acme.myshopify.com',
  status: 'active',
  lastSyncStatus: 'healthy',
  lastSyncAt: new Date(Date.now() - 42 * 60_000),
} as any, products = ['p1', 'p2'], variants = 4 } = {}) {
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db: {
    collection: (name: string) => {
      if (name === 'shop_connections') return { findOne: async (filter: any) => filter.orgId === 'org_a' ? connection : null };
      if (name === 'flowpoint_inventory') {
        return {
          distinct: async (_field: string, filter: any) => filter.orgId === 'org_a' ? products : [],
          countDocuments: async (filter: any) => filter.orgId === 'org_a' ? variants : 0,
        };
      }
      throw new Error(`Unexpected collection ${name}`);
    },
  } } });
}

const request = () => new NextRequest('https://app.example/api/sync/status');

beforeEach(() => {
  jest.clearAllMocks();
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'user-a', role: 'operator' });
});

test('denies unauthenticated callers before database access', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Unauthorized', 401));
  expect((await GET(request())).status).toBe(401);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('reports freshness and org-scoped counts for a connected shop', async () => {
  setupDb();
  const response = await GET(request());
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({
    orgId: 'org_a',
    shopDomain: 'acme.myshopify.com',
    status: 'healthy',
    freshnessMinutes: 42,
    freshnessColor: 'green',
    recommendationsActive: true,
    productCount: 2,
    inventoryCount: 4,
    connected: true,
  });
});

test('unconnected workspace is explicitly disconnected with no recommendations', async () => {
  setupDb({ connection: null });
  const body = await (await GET(request())).json();
  expect(body).toMatchObject({
    connected: false,
    status: 'never',
    recommendationsActive: false,
    freshnessColor: 'red',
  });
});

test('unhealthy sync disables recommendations', async () => {
  setupDb({ connection: {
    orgId: 'org_a', shopDomain: 'acme.myshopify.com', status: 'active',
    lastSyncStatus: 'unhealthy', lastSyncAt: new Date(Date.now() - 400 * 60_000),
  } });
  const body = await (await GET(request())).json();
  expect(body.recommendationsActive).toBe(false);
  expect(body.freshnessColor).toBe('red');
});
