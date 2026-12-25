/** @jest-environment node */
jest.unmock('mongodb');
import { bootstrapShopifySync, type SyncDb } from '../lib/shopify/sync';
import { drainAllShopifyWorkspaces, drainShopifyJobs } from '../lib/shopify/jobs';
import { recomputeScoreboard } from '../lib/scoreboard/recompute';
import {
  decryptAccessToken,
  encryptAccessToken,
  serializeAccessToken,
  type EncryptedAccessToken,
} from '../lib/shopify/crypto';
import { refreshOfflineToken, type ShopifyHttp } from '../lib/shopify/oauth';

type Doc = Record<string, any>;

function matches(doc: Doc, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return (expected as Array<Record<string, any>>).some((f) => matches(doc, f));
    if (key === '$and') return (expected as Array<Record<string, any>>).every((f) => matches(doc, f));
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$in' in expected) return (expected.$in as unknown[]).includes(actual);
      if ('$ne' in expected) return actual !== expected.$ne;
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
      if ('$lte' in expected) return actual <= expected.$lte;
      if ('$gte' in expected) return actual >= expected.$gte;
      if ('$gt' in expected) return actual > expected.$gt;
      return false;
    }
    return actual === expected;
  });
}

class FakeCollection {
  docs: Doc[] = [];
  constructor(seed: Doc[] = []) { this.docs = seed.map((d) => ({ ...d })); }

  async findOne(filter: Record<string, any>) {
    return this.docs.find((d) => matches(d, filter)) ?? null;
  }

  applyUpdate(doc: Doc, update: Record<string, any>) {
    if (update.$set) Object.assign(doc, update.$set);
    if (update.$unset) for (const k of Object.keys(update.$unset)) delete doc[k];
    if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] ?? 0) + (v as number);
  }

  async updateOne(filter: Record<string, any>, update: Record<string, any>, opts?: { upsert?: boolean }) {
    const doc = this.docs.find((d) => matches(d, filter));
    if (doc) { this.applyUpdate(doc, update); return { matchedCount: 1, upsertedCount: 0 }; }
    if (opts?.upsert) {
      const created: Doc = { _id: `id-${this.docs.length + 1}`, ...(update.$setOnInsert ?? {}), ...Object.fromEntries(Object.entries(filter).filter(([, v]) => v === null || typeof v !== 'object')) };
      this.applyUpdate(created, update);
      this.docs.push(created);
      return { matchedCount: 0, upsertedCount: 1 };
    }
    return { matchedCount: 0, upsertedCount: 0 };
  }

  async deleteOne(filter: Record<string, any>) {
    const index = this.docs.findIndex((d) => matches(d, filter));
    if (index >= 0) this.docs.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  }

  find(filter: Record<string, any>) {
    let rows = this.docs.filter((d) => matches(d, filter));
    const cursor: any = {
      sort: (spec: Record<string, number>) => {
        rows = [...rows].sort((a, b) => {
          for (const [k, dir] of Object.entries(spec)) {
            if (a[k] < b[k]) return -dir;
            if (a[k] > b[k]) return dir;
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

  async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>, opts?: any) {
    let rows = this.docs.filter((d) => matches(d, filter));
    if (opts?.sort?.createdAt) rows = [...rows].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    const doc = rows[0];
    if (!doc) return null;
    this.applyUpdate(doc, update);
    return doc;
  }

  async insertOne(doc: Doc) { this.docs.push(doc); return { insertedId: doc._id ?? 'new' }; }

  async distinct(field: string, filter: Record<string, any>) {
    return [...new Set(this.docs.filter((d) => matches(d, filter)).map((d) => d[field]))];
  }
}

function makeDb(collections: Record<string, FakeCollection>): SyncDb {
  return {
    collection: (name: string) => {
      collections[name] ??= new FakeCollection();
      return collections[name] as never;
    },
  } as SyncDb;
}

const KEY = Buffer.alloc(32, 7).toString('base64');
process.env.TOKEN_ENCRYPTION_KEY = KEY;
process.env.SHOPIFY_API_KEY = 'test-api-key';
process.env.SHOPIFY_API_SECRET = 'test-api-secret';
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';

function connectionDoc() {
  return {
    _id: 'conn-1',
    orgId: 'org_a',
    shopDomain: 'acme.myshopify.com',
    status: 'active',
    accessTokenEnc: serializeAccessToken(
      encryptAccessToken('shpat_test_token', 'org_a', 'acme.myshopify.com', KEY, 'access'),
    ),
    lastSyncStatus: 'never',
  };
}

const NOW = new Date('2026-11-25T10:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function fakeHttp() {
  const calls: string[] = [];
  const usedTokens: Array<string | undefined> = [];
  const http: ShopifyHttp = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    usedTokens.push(headers['x-shopify-access-token']);
    if (String(url).includes('/admin/oauth/access_token')) {
      const params = new URLSearchParams(String(init?.body ?? ''));
      if (params.get('grant_type') !== 'refresh_token' || params.get('refresh_token') !== 'refresh_old') {
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) } as never;
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          access_token: 'shpat_new',
          refresh_token: 'refresh_new',
          expires_in: 3600,
          refresh_token_expires_in: 86_400,
          scope: 'read_products,read_inventory,read_orders,read_locations',
        }),
      } as never;
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    const query = String(body.query ?? '');
    calls.push(query.includes('orders(') ? 'orders' : query.includes('products(') ? 'products' : 'single');
    const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) });
    if (query.includes('product(id:')) {
      return ok({ product: {
        id: 'gid://shopify/Product/111', title: 'Tee', status: 'ACTIVE',
        variants: { edges: [{ node: { id: 'gid://shopify/ProductVariant/1001', title: 'Blue / M', sku: 'TEE-BLU-M', price: '999.00', inventoryQuantity: 18, inventoryItem: { id: 'gid://shopify/InventoryItem/5001', unitCost: '350.00' } } }] },
      } });
    }
    if (query.includes('order(id:')) {
      return ok({ order: {
        id: 'gid://shopify/Order/9001', name: '#9001', createdAt: daysAgo(2), processedAt: daysAgo(2), cancelledAt: null, financialStatus: 'paid',
        lineItems: { edges: [{ node: { sku: 'TEE-BLU-M', quantity: 5, currentQuantity: 5, originalUnitPriceSet: { shopMoney: { amount: '999.00' } }, variant: { id: 'gid://shopify/ProductVariant/1001' } } }] },
      } });
    }
    if (query.includes('orders(')) {
      return ok({ orders: {
        edges: [
          { node: { id: 'gid://shopify/Order/9001', name: '#9001', createdAt: daysAgo(2), processedAt: daysAgo(2), cancelledAt: null, financialStatus: 'paid', lineItems: { edges: [{ node: { sku: 'TEE-BLU-M', quantity: 5, currentQuantity: 5, originalUnitPriceSet: { shopMoney: { amount: '999.00' } }, variant: { id: 'gid://shopify/ProductVariant/1001' } } }] } } },
          { node: { id: 'gid://shopify/Order/9002', name: '#9002', createdAt: daysAgo(80), processedAt: daysAgo(80), cancelledAt: daysAgo(79), financialStatus: 'refunded', lineItems: { edges: [{ node: { sku: 'KURTA-RED-XL', quantity: 3, currentQuantity: 0, originalUnitPriceSet: { shopMoney: { amount: '799.00' } }, variant: { id: 'gid://shopify/ProductVariant/1002' } } }] } } },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      } });
    }
    return ok({ products: {
      edges: [
        { node: { id: 'gid://shopify/Product/111', title: 'Tee', status: 'ACTIVE', variants: { edges: [{ node: { id: 'gid://shopify/ProductVariant/1001', title: 'Blue / M', sku: 'TEE-BLU-M', price: '999.00', inventoryQuantity: 18, inventoryItem: { id: 'gid://shopify/InventoryItem/5001', unitCost: '350.00' } } }] } } },
        { node: { id: 'gid://shopify/Product/222', title: 'Kurta', status: 'ACTIVE', variants: { edges: [{ node: { id: 'gid://shopify/ProductVariant/1002', title: 'Red / XL', sku: 'KURTA-RED-XL', price: '799.00', inventoryQuantity: 200, inventoryItem: { id: 'gid://shopify/InventoryItem/5002', unitCost: null } } }] } } },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    } });
  };
  return { http, calls, usedTokens };
}

test('bootstrap sync upserts inventory/orders, marks health and recomputes', async () => {
  const collections: Record<string, FakeCollection> = {
    shop_connections: new FakeCollection([connectionDoc()]),
  };
  const db = makeDb(collections);
  const { http } = fakeHttp();

  const result = await bootstrapShopifySync(db, {
    orgId: 'org_a', shopDomain: 'acme.myshopify.com', http, now: NOW,
  });
  expect(result).toEqual({ products: 2, variants: 2, orders: 2 });

  const inventory = collections.flowpoint_inventory.docs;
  expect(inventory).toHaveLength(2);
  const tee = inventory.find((d) => d.shopifyVariantId === '1001')!;
  expect(tee).toMatchObject({ sku: 'TEE-BLU-M', quantityOnHand: 18, priceInr: 999, unitCostInr: 350, costSource: 'shopify' });
  const kurta = inventory.find((d) => d.shopifyVariantId === '1002')!;
  expect(kurta.costSource).toBe('missing');
  expect(kurta.inrAtRisk).toBeNull();

  const conn = collections.shop_connections.docs[0];
  expect(conn.lastSyncStatus).toBe('healthy');
  expect(conn.lastSyncAt).toEqual(NOW);
  expect(collections.sync_cursors.docs).toHaveLength(2);
  expect(collections.flowpoint_orders.docs).toHaveLength(2);
});

test('recompute excludes canceled orders from demand', async () => {
  const collections: Record<string, FakeCollection> = {
    flowpoint_inventory: new FakeCollection([
      { _id: 'inv-1', orgId: 'org_a', shopifyVariantId: '1001', quantityOnHand: 10, priceInr: 999, unitCostInr: 350, costSource: 'csv' },
      { _id: 'inv-2', orgId: 'org_a', shopifyVariantId: '1002', quantityOnHand: 200, priceInr: 799, unitCostInr: 300, costSource: 'csv' },
    ]),
    flowpoint_orders: new FakeCollection([
      { _id: 'o1', orgId: 'org_a', shopifyOrderId: '9001', processedAt: daysAgo(2), lineItems: [{ shopifyVariantId: '1001', quantity: 90, priceInr: 999 }] },
      { _id: 'o2', orgId: 'org_a', shopifyOrderId: '9002', processedAt: daysAgo(80), cancelledAt: daysAgo(79), lineItems: [{ shopifyVariantId: '1002', quantity: 5, priceInr: 799 }] },
      { _id: 'o3', orgId: 'org_a', shopifyOrderId: '9003', processedAt: daysAgo(85), lineItems: [{ shopifyVariantId: '1002', quantity: 5, priceInr: 799 }] },
    ]),
  };
  const db = makeDb(collections);
  const result = await recomputeScoreboard(db, 'org_a', { now: NOW });
  expect(result.variants).toBe(2);

  const docs = collections.flowpoint_inventory.docs;
  const kurta = docs.find((d) => d.shopifyVariantId === '1002')!;
  // Only the live order counts: 5 units 85 days ago over 90 days.
  expect(kurta.ageDays).toBe(85);
  expect(kurta.velocityScore).toBeCloseTo(5 / 3, 5);
  expect(kurta.lane).toBe('C_KILL');
  expect(kurta.inrAtRisk).toBe(60000);
  expect(kurta.reasonLine).toContain('C-slow');

  const tee = docs.find((d) => d.shopifyVariantId === '1001')!;
  expect(tee.abcClass).toBe('A');
  expect(Number(tee.daysOfCover)).toBeLessThan(14);
  expect(tee.lane).toBe('A_PROTECT');
});

test('job drain processes a queued bootstrap job and completes it', async () => {
  const collections: Record<string, FakeCollection> = {
    shop_connections: new FakeCollection([connectionDoc()]),
    shopify_jobs: new FakeCollection([{
      _id: 'job-1', orgId: 'org_a', shopDomain: 'acme.myshopify.com',
      type: 'shopify/bootstrap-sync', status: 'queued', attempts: 0, createdAt: NOW,
    }]),
  };
  const db = makeDb(collections) as never;
  const { http } = fakeHttp();
  const result = await drainShopifyJobs(db, 'org_a', http, 5);
  expect(result.processed).toBe(1);
  expect(collections.shopify_jobs.docs[0].status).toBe('completed');
  expect(collections.flowpoint_inventory.docs.length).toBe(2);
});

test('job drain processes pending recompute requests from cost uploads', async () => {
  const collections: Record<string, FakeCollection> = {
    scoreboard_recompute_requests: new FakeCollection([{
      _id: 'r1', orgId: 'org_a', reason: 'cost_csv', status: 'pending', createdAt: NOW,
    }]),
    flowpoint_inventory: new FakeCollection([
      { _id: 'inv-1', orgId: 'org_a', shopifyVariantId: '1001', quantityOnHand: 5, priceInr: 10, unitCostInr: 4, costSource: 'csv' },
    ]),
    flowpoint_orders: new FakeCollection([]),
  };
  const db = makeDb(collections) as never;
  const { http } = fakeHttp();
  const result = await drainShopifyJobs(db, 'org_a', http, 5);
  expect(result.recomputed).toBe(1);
  expect(collections.scoreboard_recompute_requests.docs[0].status).toBe('done');
  expect(collections.flowpoint_inventory.docs[0].metricsComputedAt).toBeInstanceOf(Date);
});

test('expired access token is refreshed and rotated before GraphQL sync', async () => {
  const connection = {
    ...connectionDoc(),
    accessTokenExpiresAt: new Date(NOW.getTime() - 1000),
    refreshTokenEnc: serializeAccessToken(
      encryptAccessToken('refresh_old', 'org_a', 'acme.myshopify.com', KEY, 'refresh'),
    ),
    refreshTokenExpiresAt: new Date(NOW.getTime() + 86_400_000),
  };
  const collections: Record<string, FakeCollection> = {
    shop_connections: new FakeCollection([connection]),
  };
  const db = makeDb(collections);
  const { http, usedTokens } = fakeHttp();

  await bootstrapShopifySync(db, {
    orgId: 'org_a', shopDomain: 'acme.myshopify.com', http, now: NOW,
  });

  const graphqlTokens = usedTokens.filter(Boolean);
  expect(graphqlTokens.length).toBeGreaterThan(0);
  expect(new Set(graphqlTokens)).toEqual(new Set(['shpat_new']));

  const stored = collections.shop_connections.docs[0];
  const access = JSON.parse(stored.accessTokenEnc) as EncryptedAccessToken;
  const refresh = JSON.parse(stored.refreshTokenEnc) as EncryptedAccessToken;
  expect(decryptAccessToken(access, 'org_a', 'acme.myshopify.com', KEY, 'access')).toBe('shpat_new');
  expect(decryptAccessToken(refresh, 'org_a', 'acme.myshopify.com', KEY, 'refresh')).toBe('refresh_new');
  expect(new Date(stored.accessTokenExpiresAt).getTime()).toBe(NOW.getTime() + 3600 * 1000);
});

test('expired access token without a refresh token fails closed', async () => {
  const connection = {
    ...connectionDoc(),
    accessTokenExpiresAt: new Date(NOW.getTime() - 1000),
  };
  const collections: Record<string, FakeCollection> = {
    shop_connections: new FakeCollection([connection]),
  };
  const db = makeDb(collections);
  const { http } = fakeHttp();
  await expect(bootstrapShopifySync(db, {
    orgId: 'org_a', shopDomain: 'acme.myshopify.com', http, now: NOW,
  })).rejects.toThrow('no refresh token is stored');
});

test('reconcile sweep enqueues a bootstrap for every active workspace', async () => {
  const collections: Record<string, FakeCollection> = {
    shop_connections: new FakeCollection([
      { _id: 'c1', orgId: 'org_a', shopDomain: 'acme.myshopify.com', status: 'active', accessTokenEnc: 'revoked' },
      { _id: 'c2', orgId: 'org_b', shopDomain: 'beta.myshopify.com', status: 'active', accessTokenEnc: 'revoked' },
      { _id: 'c3', orgId: 'org_c', shopDomain: 'gone.myshopify.com', status: 'uninstalled', accessTokenEnc: 'revoked' },
    ]),
    shopify_jobs: new FakeCollection([]),
    flowpoint_inventory: new FakeCollection([]),
    flowpoint_orders: new FakeCollection([]),
  };
  const db = makeDb(collections) as never;
  const { http } = fakeHttp();

  const results = await drainAllShopifyWorkspaces(db, http, 5, NOW);

  expect(results.map((r) => r.orgId)).toEqual(['org_a', 'org_b']);
  // Revoked tokens fail the bootstrap inside the drain; the sweep still
  // visited every active workspace instead of stopping at the first failure.
  expect(results.every((r) => r.failed === 1)).toBe(true);
  const bootstraps = collections.shopify_jobs.docs.filter((j) => j.type === 'shopify/bootstrap-sync');
  expect(bootstraps.map((j) => j.orgId)).toEqual(['org_a', 'org_b']);
});

test('refreshOfflineToken parses rotation and rejects HTTP failures', async () => {
  const config = {
    apiKey: 'test-api-key',
    apiSecret: 'test-api-secret',
    apiVersion: '2026-07',
    scopes: ['read_products', 'read_inventory', 'read_orders', 'read_locations'],
    redirectUri: 'http://localhost:3000/api/shopify/callback',
    appUrl: 'http://localhost:3000',
  } as never;
  const { http } = fakeHttp();
  await expect(refreshOfflineToken(http, config, 'acme.myshopify.com', 'refresh_old'))
    .resolves.toMatchObject({ accessToken: 'shpat_new', refreshToken: 'refresh_new', expiresIn: 3600 });
  await expect(refreshOfflineToken(http, config, 'acme.myshopify.com', 'wrong'))
    .resolves.toBeNull();
});
