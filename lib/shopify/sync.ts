import {
  decryptAccessToken,
  type EncryptedAccessToken,
} from '@/lib/shopify/crypto';
import { readShopifyConfig, shopifyEncryptionKey } from '@/lib/shopify/config';
import { persistRefreshedTokens } from '@/lib/shopify/connection';
import { refreshOfflineToken } from '@/lib/shopify/oauth';
import {
  fetchAllOrders,
  fetchAllProducts,
  fetchOrderById,
  fetchProductById,
  type ShopifyOrder,
  type ShopifyProduct,
} from '@/lib/shopify/client';
import type { ShopifyHttp } from '@/lib/shopify/oauth';
import { recomputeScoreboard, type RecomputeDb } from '@/lib/scoreboard/recompute';

export interface SyncCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, any> | null>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean },
  ): Promise<unknown>;
  deleteOne(filter: Record<string, unknown>): Promise<unknown>;
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  distinct(field: string, filter: Record<string, unknown>): Promise<unknown[]>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<Record<string, any> | null>;
  find(filter: Record<string, unknown>): {
    sort(spec: Record<string, number>): {
      limit(count: number): { toArray(): Promise<Array<Record<string, any>>> };
    };
    toArray(): Promise<Array<Record<string, any>>>;
  };
}

export interface SyncDb extends RecomputeDb {
  collection(name: string): SyncCollection;
}

export interface SyncResult {
  products: number;
  variants: number;
  orders: number;
}

function parseStoredToken(value: unknown): EncryptedAccessToken | null {
  if (typeof value !== 'string' || value === 'revoked') return null;
  try {
    const parsed = JSON.parse(value) as EncryptedAccessToken;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

const REFRESH_SKEW_MS = 60_000;

async function loadAccessToken(
  db: SyncDb,
  orgId: string,
  shopDomain: string,
  http: ShopifyHttp,
  now: Date,
): Promise<string> {
  const connection = await db.collection('shop_connections').findOne({
    orgId,
    shopDomain,
    status: 'active',
  });
  const stored = parseStoredToken(connection?.accessTokenEnc);
  if (!connection || !stored) {
    throw new Error('Shopify connection is not available');
  }
  const key = shopifyEncryptionKey();
  if (!key) throw new Error('Shopify token encryption key is not configured');
  const accessToken = decryptAccessToken(stored, orgId, shopDomain, key, 'access');

  const expiresAt = connection.accessTokenExpiresAt
    ? new Date(connection.accessTokenExpiresAt)
    : null;
  if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() - now.getTime() > REFRESH_SKEW_MS) {
    return accessToken;
  }

  const storedRefresh = parseStoredToken(connection.refreshTokenEnc);
  if (!storedRefresh) {
    throw new Error('Shopify access token expired and no refresh token is stored');
  }
  const refreshToken = decryptAccessToken(storedRefresh, orgId, shopDomain, key, 'refresh');
  const config = readShopifyConfig();
  const refreshed = await refreshOfflineToken(http, config, shopDomain, refreshToken);
  if (!refreshed) {
    throw new Error('Shopify token refresh failed');
  }
  await persistRefreshedTokens(db as never, {
    orgId,
    shopDomain,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    expiresIn: refreshed.expiresIn,
    refreshTokenExpiresIn: refreshed.refreshTokenExpiresIn,
    encryptionKey: key,
    now,
  });
  return refreshed.accessToken;
}

async function upsertProduct(
  db: SyncDb,
  orgId: string,
  shopDomain: string,
  product: ShopifyProduct,
  now: Date,
): Promise<number> {
  const inventory = db.collection('flowpoint_inventory');
  let variants = 0;
  for (const variant of product.variants) {
    variants += 1;
    const existing = await inventory.findOne({ orgId, shopifyVariantId: variant.id });
    // A merchant-supplied CSV cost wins over the Shopify unit cost.
    const keepCsvCost =
      existing?.costSource === 'csv' && typeof existing.unitCostInr === 'number';
    const costSource = keepCsvCost
      ? 'csv'
      : variant.unitCostInr != null
        ? 'shopify'
        : 'missing';
    await inventory.updateOne(
      { orgId, shopifyVariantId: variant.id },
      {
        $set: {
          orgId,
          shopDomain,
          shopifyProductId: product.id,
          shopifyVariantId: variant.id,
          shopifyInventoryItemId: variant.inventoryItemId,
          sku: variant.sku,
          title: product.title,
          variantTitle: variant.title || undefined,
          // Shopify inventoryQuantity is the available quantity (excludes
          // committed/unavailable), which is the sellable stock figure.
          quantityOnHand: variant.quantityOnHand,
          priceInr: variant.priceInr,
          unitCostInr: keepCsvCost ? existing.unitCostInr : variant.unitCostInr,
          costSource,
          shopifyUpdatedAt: now,
          updatedAt: now,
        },
        $setOnInsert: {
          orgId,
          shopDomain,
          abcClass: 'B',
          velocityScore: 0,
          turnoverRatio: 0,
          ageDays: 0,
          demandTrend: 'no_data',
          seasonalPattern: false,
          inrAtRisk: null,
          daysOfCover: null,
          lane: 'B_WATCH',
          rankScore: 0,
          reasonLine: '',
          metricsComputedAt: now,
          createdAt: now,
        },
      },
      { upsert: true },
    );
  }
  return variants;
}

async function upsertOrder(
  db: SyncDb,
  orgId: string,
  shopDomain: string,
  order: ShopifyOrder,
  now: Date,
): Promise<void> {
  await db.collection('flowpoint_orders').updateOne(
    { orgId, shopifyOrderId: order.id },
    {
      $set: {
        orgId,
        shopDomain,
        shopifyOrderId: order.id,
        shopifyOrderNumber: order.orderNumber,
        processedAt: order.processedAt,
        financialStatus: order.financialStatus,
        cancelledAt: order.cancelledAt,
        lineItems: order.lineItems,
        updatedAt: now,
      },
      $setOnInsert: { orgId, shopDomain, shopifyOrderId: order.id, createdAt: now },
    },
    { upsert: true },
  );
}

async function markSyncSuccess(
  db: SyncDb,
  orgId: string,
  shopDomain: string,
  resource: 'products' | 'orders',
  now: Date,
): Promise<void> {
  await db.collection('shop_connections').updateOne(
    { orgId, shopDomain },
    {
      $set: { lastSyncAt: now, lastSyncStatus: 'healthy', updatedAt: now },
      $unset: { lastSyncError: '' },
    },
  );
  await db.collection('sync_cursors').updateOne(
    { orgId, shopDomain, resource },
    { $set: { orgId, shopDomain, resource, lastSuccessAt: now, updatedAt: now } },
    { upsert: true },
  );
}

/**
 * Full bootstrap: products/variants, then the trailing order window used for
 * velocity (spec §6.1: 90 days), then a scoreboard recompute. Shopify's
 * read_orders scope normally exposes 60 days; the wider query is attempted
 * and whatever the shop returns is what velocity is honestly based on.
 */
export async function bootstrapShopifySync(
  db: SyncDb,
  input: { orgId: string; shopDomain: string; http: ShopifyHttp; now?: Date; orderWindowDays?: number },
): Promise<SyncResult> {
  const now = input.now ?? new Date();
  const token = await loadAccessToken(db, input.orgId, input.shopDomain, input.http, now);

  const products = await fetchAllProducts(input.http, input.shopDomain, token);
  let variants = 0;
  for (const product of products) {
    variants += await upsertProduct(db, input.orgId, input.shopDomain, product, now);
  }
  await markSyncSuccess(db, input.orgId, input.shopDomain, 'products', now);

  const since = new Date(now.getTime() - (input.orderWindowDays ?? 90) * 86_400_000);
  const orders = await fetchAllOrders(input.http, input.shopDomain, token, since.toISOString());
  for (const order of orders) {
    await upsertOrder(db, input.orgId, input.shopDomain, order, now);
  }
  await markSyncSuccess(db, input.orgId, input.shopDomain, 'orders', now);

  await recomputeScoreboard(db, input.orgId, { now, freshnessMinutes: 0 });
  return { products: products.length, variants, orders: orders.length };
}

export async function syncShopifyProduct(
  db: SyncDb,
  input: { orgId: string; shopDomain: string; http: ShopifyHttp; productId: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const token = await loadAccessToken(db, input.orgId, input.shopDomain, input.http, now);
  const product = await fetchProductById(input.http, input.shopDomain, token, input.productId);
  if (!product) {
    await db.collection('flowpoint_inventory').deleteOne({
      orgId: input.orgId,
      shopifyProductId: input.productId,
    });
    return false;
  }
  await upsertProduct(db, input.orgId, input.shopDomain, product, now);
  await recomputeScoreboard(db, input.orgId, { now });
  return true;
}

export async function removeShopifyProduct(
  db: SyncDb,
  orgId: string,
  productId: string,
  now = new Date(),
): Promise<void> {
  await db.collection('flowpoint_inventory').deleteOne({ orgId, shopifyProductId: productId });
  await recomputeScoreboard(db, orgId, { now });
}

export async function syncShopifyOrder(
  db: SyncDb,
  input: { orgId: string; shopDomain: string; http: ShopifyHttp; orderId: string; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const token = await loadAccessToken(db, input.orgId, input.shopDomain, input.http, now);
  const order = await fetchOrderById(input.http, input.shopDomain, token, input.orderId);
  if (!order) return false;
  await upsertOrder(db, input.orgId, input.shopDomain, order, now);
  await recomputeScoreboard(db, input.orgId, { now });
  return true;
}

export interface ShopifyJob {
  orgId: string;
  shopDomain: string;
  type: string;
  topic?: string;
  productId?: string;
  orderId?: string;
}

/** Topic routing for a claimed webhook/bootstrap job (spec §5.5). */
export async function handleShopifyJob(
  db: SyncDb,
  job: ShopifyJob,
  http: ShopifyHttp,
  now = new Date(),
): Promise<void> {
  if (job.type === 'shopify/bootstrap-sync') {
    await bootstrapShopifySync(db, { orgId: job.orgId, shopDomain: job.shopDomain, http, now });
    return;
  }
  switch (job.topic) {
    case 'products/update':
    case 'inventory_levels/update':
      if (job.productId) {
        await syncShopifyProduct(db, {
          orgId: job.orgId, shopDomain: job.shopDomain, http, productId: job.productId, now,
        });
      }
      return;
    case 'products/delete':
      if (job.productId) await removeShopifyProduct(db, job.orgId, job.productId, now);
      return;
    case 'orders/create':
    case 'orders/updated':
    case 'orders/cancelled':
      if (job.orderId) {
        await syncShopifyOrder(db, {
          orgId: job.orgId, shopDomain: job.shopDomain, http, orderId: job.orderId, now,
        });
      }
      return;
    case 'shop/update':
      await db.collection('shop_connections').updateOne(
        { orgId: job.orgId, shopDomain: job.shopDomain },
        { $set: { updatedAt: now } },
      );
      return;
    default:
      return;
  }
}
