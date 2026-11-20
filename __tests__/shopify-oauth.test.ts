/** @jest-environment node */
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { PHASE0_SCOPES, normalizeShopDomain, scopesArePhase0 } from '@/lib/shopify/oauth';
import {
  SHOPIFY_OAUTH_COOKIE, createShopifyOAuthState, decryptAccessToken, encryptAccessToken,
  verifyShopifyOAuthQueryHmac,
} from '@/lib/shopify/crypto';
import { GET as install } from '@/app/api/shopify/install/route';
import { GET as callback } from '@/app/api/shopify/callback/route';

jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));

const auth = { orgId: 'org_a', userId: 'admin_a', role: 'admin' };
const key = Buffer.alloc(32, 9).toString('base64');
const secret = 'shopify-app-secret';
const insertOne = jest.fn();
const findOneAndDelete = jest.fn();
const findOne = jest.fn();
const updateOne = jest.fn();
const jobInsert = jest.fn();

const originalEnv = {
  SHOPIFY_API_KEY: process.env.SHOPIFY_API_KEY,
  SHOPIFY_API_SECRET: process.env.SHOPIFY_API_SECRET,
  SHOPIFY_SCOPES: process.env.SHOPIFY_SCOPES,
  SHOPIFY_API_VERSION: process.env.SHOPIFY_API_VERSION,
  TOKEN_ENCRYPTION_KEY: process.env.TOKEN_ENCRYPTION_KEY,
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SHOPIFY_API_KEY = 'shopify-key';
  process.env.SHOPIFY_API_SECRET = secret;
  process.env.SHOPIFY_SCOPES = PHASE0_SCOPES.join(',');
  process.env.SHOPIFY_API_VERSION = '2026-07';
  process.env.TOKEN_ENCRYPTION_KEY = key;
  process.env.NEXT_PUBLIC_APP_URL = 'https://app.example';
  (requireCapability as jest.Mock).mockResolvedValue(auth);
  findOne.mockResolvedValue(null);
  findOneAndDelete.mockResolvedValue({ orgId: auth.orgId });
  updateOne.mockResolvedValue({ acknowledged: true });
  jobInsert.mockResolvedValue({ acknowledged: true });
  (dbConnect as jest.Mock).mockResolvedValue({
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'oauth_states') return { insertOne, findOneAndDelete };
          if (name === 'shop_connections') return { findOne, updateOne };
          if (name === 'shopify_jobs') return { insertOne: jobInsert };
          throw new Error(`Unexpected collection ${name}`);
        },
      },
    },
  });
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (String(url).includes('/admin/oauth/access_token')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: 'super-secret-token',
          scope: PHASE0_SCOPES.join(','),
          refresh_token: 'shprt_fixture',
          expires_in: 3600,
          refresh_token_expires_in: 7776000,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ data: { shop: { id: 'gid://shopify/Shop/99' } } }) };
  });
});

afterAll(() => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function signedCallback(state: string, shop = 'acme.myshopify.com', now = Date.now()) {
  const params = new URLSearchParams({
    code: 'fixture-code',
    host: 'fixture-host',
    shop,
    state,
    timestamp: String(Math.floor(now / 1000)),
  });
  const message = [...params.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  params.set('hmac', createHmac('sha256', secret).update(message).digest('hex'));
  return new NextRequest(`https://app.example/api/shopify/callback?${params.toString()}`, {
    headers: { cookie: `${SHOPIFY_OAUTH_COOKIE}=${state}` },
  });
}

test('shop domains are only the myshopify host', () => {
  expect(normalizeShopDomain(' Acme.myshopify.com ')).toBe('acme.myshopify.com');
  expect(normalizeShopDomain('acme.myshopify.com.evil.test')).toBeNull();
  expect(normalizeShopDomain('https://acme.myshopify.com/admin')).toBeNull();
  expect(normalizeShopDomain('not-a-shop.com')).toBeNull();
  expect(scopesArePhase0(`${PHASE0_SCOPES.join(',')} ,write_products`)).toBe(false);
  expect(scopesArePhase0(PHASE0_SCOPES.join(','))).toBe(true);
});

test('access tokens are bound to the workspace and shop', () => {
  const encrypted = encryptAccessToken('super-secret-token', 'org_a', 'acme.myshopify.com', key);
  expect(JSON.stringify(encrypted)).not.toContain('super-secret-token');
  expect(decryptAccessToken(encrypted, 'org_a', 'acme.myshopify.com', key)).toBe('super-secret-token');
  expect(() => decryptAccessToken(encrypted, 'org_b', 'acme.myshopify.com', key)).toThrow();
  expect(() => decryptAccessToken(encrypted, 'org_a', 'other.myshopify.com', key)).toThrow();
  const refresh = encryptAccessToken('shprt_fixture', 'org_a', 'acme.myshopify.com', key, 'refresh');
  expect(decryptAccessToken(refresh, 'org_a', 'acme.myshopify.com', key, 'refresh')).toBe('shprt_fixture');
  expect(() => decryptAccessToken(encrypted, 'org_a', 'acme.myshopify.com', key, 'refresh')).toThrow();
  expect(() => decryptAccessToken(refresh, 'org_a', 'acme.myshopify.com', key, 'access')).toThrow();
});

test('oauth callback hmac rejects a tampered query and a stale timestamp', () => {
  const state = createShopifyOAuthState(
    { orgId: auth.orgId, userId: auth.userId, shopDomain: 'acme.myshopify.com' },
    key,
  );
  const request = signedCallback(state);
  const params = new URL(request.url).searchParams;
  expect(verifyShopifyOAuthQueryHmac(params, secret)).toBe(true);
  expect(verifyShopifyOAuthQueryHmac(params, 'other-secret')).toBe(false);
  params.set('shop', 'evil.myshopify.com');
  expect(verifyShopifyOAuthQueryHmac(params, secret)).toBe(false);
  const stale = signedCallback(state, 'acme.myshopify.com', Date.now() - 11 * 60_000);
  expect(verifyShopifyOAuthQueryHmac(new URL(stale.url).searchParams, secret)).toBe(false);
});

test('non-admins cannot start or finish a shop connection', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Forbidden', 403));
  expect((await install(new NextRequest('https://app.example/api/shopify/install?shop=acme.myshopify.com'))).status).toBe(403);
  const state = createShopifyOAuthState(
    { orgId: auth.orgId, userId: auth.userId, shopDomain: 'acme.myshopify.com' },
    key,
  );
  expect((await callback(signedCallback(state))).status).toBe(403);
  expect(dbConnect).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('install redirects only to the validated shop with Phase 0 scopes', async () => {
  const response = await install(new NextRequest('https://app.example/api/shopify/install?shop=acme.myshopify.com'));
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('location') ?? '');
  expect(location.origin).toBe('https://acme.myshopify.com');
  expect(location.pathname).toBe('/admin/oauth/authorize');
  expect(location.searchParams.get('scope')).toBe(PHASE0_SCOPES.join(','));
  expect(location.searchParams.get('client_id')).toBe('shopify-key');
  expect(location.searchParams.get('redirect_uri')).toBe('https://app.example/api/shopify/callback');
  expect(response.headers.get('set-cookie')).toContain('HttpOnly');
  expect(response.headers.get('set-cookie')).toContain('flowpilot_shopify_oauth');
  expect(insertOne.mock.calls[0][0]).toMatchObject({
    orgId: auth.orgId, userId: auth.userId, shopDomain: 'acme.myshopify.com', provider: 'shopify',
  });
  expect(global.fetch).not.toHaveBeenCalled();
});

test('install rejects a non-shop host before storing state', async () => {
  const response = await install(new NextRequest('https://app.example/api/shopify/install?shop=acme.myshopify.com.evil.test'));
  expect(response.status).toBe(400);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('install refuses scopes wider than Phase 0', async () => {
  process.env.SHOPIFY_SCOPES = 'read_products,write_products';
  expect((await install(new NextRequest('https://app.example/api/shopify/install?shop=acme.myshopify.com'))).status).toBe(503);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('callback stores an encrypted token and queues bootstrap without calling GraphQL sync', async () => {
  const state = createShopifyOAuthState(
    { orgId: auth.orgId, userId: auth.userId, shopDomain: 'acme.myshopify.com' },
    key,
  );
  const response = await callback(signedCallback(state));
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('location') ?? '');
  expect(location.pathname).toBe('/connect');
  expect(location.searchParams.get('status')).toBe('ok');
  expect(location.toString()).not.toContain('super-secret-token');
  const tokenCall = (global.fetch as jest.Mock).mock.calls[0];
  expect(String(tokenCall[0])).toBe('https://acme.myshopify.com/admin/oauth/access_token');
  expect(String(tokenCall[0])).not.toContain('client_secret');
  expect(String(tokenCall[1].body)).toContain('expiring=1');
  expect(String((global.fetch as jest.Mock).mock.calls[1][0])).toBe('https://acme.myshopify.com/admin/api/2026-07/graphql.json');
  const saved = updateOne.mock.calls[0][1].$set;
  expect(saved.accessTokenEnc).not.toContain('super-secret-token');
  expect(saved.refreshTokenEnc).not.toContain('shprt_fixture');
  expect(saved.accessTokenExpiresAt).toBeInstanceOf(Date);
  expect(saved.accessTokenExpiresAt.getTime()).toBeGreaterThan(Date.now());
  expect(saved.scopes).toEqual([...PHASE0_SCOPES]);
  expect(saved.shopifyShopId).toBe('gid://shopify/Shop/99');
  expect(jobInsert.mock.calls[0][0]).toMatchObject({
    orgId: 'org_a', shopDomain: 'acme.myshopify.com', type: 'shopify/bootstrap-sync', status: 'queued',
  });
  expect(JSON.stringify(jobInsert.mock.calls[0][0])).not.toContain('super-secret-token');
});

test('callback rejects a bad Shopify signature before the code is exchanged', async () => {
  const state = createShopifyOAuthState(
    { orgId: auth.orgId, userId: auth.userId, shopDomain: 'acme.myshopify.com' },
    key,
  );
  const request = signedCallback(state);
  const url = new URL(request.url);
  url.searchParams.set('hmac', 'a'.repeat(64));
  const tampered = new NextRequest(url, { headers: { cookie: `${SHOPIFY_OAUTH_COOKIE}=${state}` } });
  const response = await callback(tampered);
  expect(response.status).toBe(302);
  expect(new URL(response.headers.get('location') ?? '').searchParams.get('status')).toBe('error');
  expect(findOneAndDelete).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('callback does not exchange a code for a shop owned by another workspace', async () => {
  findOne.mockImplementation(async (filter: { shopDomain?: string; status?: string }) => (
    filter.shopDomain === 'acme.myshopify.com' && !filter.status ? { orgId: 'org_b' } : null
  ));
  const state = createShopifyOAuthState(
    { orgId: auth.orgId, userId: auth.userId, shopDomain: 'acme.myshopify.com' },
    key,
  );
  const response = await callback(signedCallback(state));
  expect(new URL(response.headers.get('location') ?? '').searchParams.get('status')).toBe('error');
  expect(global.fetch).not.toHaveBeenCalled();
  expect(updateOne).not.toHaveBeenCalled();
});

test('callback rejects grants that add a write scope and does not store the token', async () => {
  (global.fetch as jest.Mock).mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ access_token: 'super-secret-token', scope: `${PHASE0_SCOPES.join(',')},write_products` }),
  });
  const state = createShopifyOAuthState(
    { orgId: auth.orgId, userId: auth.userId, shopDomain: 'acme.myshopify.com' },
    key,
  );
  const response = await callback(signedCallback(state));
  expect(new URL(response.headers.get('location') ?? '').searchParams.get('status')).toBe('error');
  expect(updateOne).not.toHaveBeenCalled();
  expect(jobInsert).not.toHaveBeenCalled();
});
