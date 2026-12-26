/** @jest-environment node */
jest.unmock('mongodb');
import { readFileSync } from 'fs';
import { join } from 'path';
import { NextRequest } from 'next/server';
import { GET } from '../app/api/admin/shopify/process/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, isAdminSecretValid, AuthorizationError } from '@/lib/auth';
import { drainAllShopifyWorkspaces, drainShopifyJobs } from '@/lib/shopify/jobs';
import { enqueueShopifyJob } from '@/lib/shopify/connection';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  isAdminSecretValid: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
jest.mock('@/lib/shopify/jobs', () => ({
  drainShopifyJobs: jest.fn(),
  drainAllShopifyWorkspaces: jest.fn(),
}));
jest.mock('@/lib/shopify/connection', () => ({ enqueueShopifyJob: jest.fn() }));

const request = (headers: Record<string, string> = {}) =>
  new NextRequest('https://app.example/api/admin/shopify/process', { headers });

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.CRON_SECRET;
  (isAdminSecretValid as jest.Mock).mockReturnValue(false);
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'user-a', role: 'admin' });
  (drainAllShopifyWorkspaces as jest.Mock).mockResolvedValue([
    { orgId: 'org_a', processed: 1, failed: 0, recomputed: 0 },
    { orgId: 'org_b', processed: 0, failed: 1, recomputed: 0 },
  ]);
  (drainShopifyJobs as jest.Mock).mockResolvedValue({ processed: 2, failed: 0, recomputed: 1 });
  (enqueueShopifyJob as jest.Mock).mockResolvedValue(undefined);
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db: {
    collection: (name: string) => name === 'shop_connections'
      ? { findOne: async () => ({ orgId: 'org_a', shopDomain: 'acme.myshopify.com', status: 'active' }) }
      : { findOne: async () => null },
  } } });
});

test('maintenance secret sweeps every workspace without a Clerk session', async () => {
  (isAdminSecretValid as jest.Mock).mockReturnValue(true);
  const response = await GET(request({ 'x-admin-secret': 'secret' }));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.mode).toBe('sweep');
  expect(body.results).toHaveLength(2);
  expect(requireCapability).not.toHaveBeenCalled();
  expect(drainAllShopifyWorkspaces).toHaveBeenCalledTimes(1);
});

test('Vercel cron bearer secret also authorizes the sweep', async () => {
  process.env.CRON_SECRET = 'cron-test-secret';
  const response = await GET(request({ authorization: 'Bearer cron-test-secret' }));
  expect(response.status).toBe(200);
  expect(drainAllShopifyWorkspaces).toHaveBeenCalledTimes(1);
});

test('anonymous calls are denied before any database work', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Unauthorized', 401));
  const response = await GET(request());
  expect(response.status).toBe(401);
  expect(dbConnect).not.toHaveBeenCalled();
  expect(drainAllShopifyWorkspaces).not.toHaveBeenCalled();
});

test('signed-in workspace admin reconciles only their workspace', async () => {
  const response = await GET(request());
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ mode: 'org', orgId: 'org_a', processed: 2 });
  expect(enqueueShopifyJob).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ orgId: 'org_a', shopDomain: 'acme.myshopify.com', type: 'shopify/bootstrap-sync' }),
  );
  expect(drainAllShopifyWorkspaces).not.toHaveBeenCalled();
});

test('scheduled sweeps live in GitHub Actions, not Vercel cron (Hobby daily limit)', () => {
  const config = JSON.parse(readFileSync(join(process.cwd(), 'vercel.json'), 'utf8')) as {
    crons?: Array<{ path: string; schedule: string }>;
  };
  expect(config.crons).toBeUndefined();
  const workflow = readFileSync(join(process.cwd(), '.github/workflows/cron-sync.yml'), 'utf8');
  expect(workflow).toContain('cron: "17 */6 * * *"');
  expect(workflow).toContain('/api/admin/shopify/process');
  expect(workflow).toContain('/api/admin/carrier/process');
  expect(workflow).toContain('CRON_SECRET');
});
