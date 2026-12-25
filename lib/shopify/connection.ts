import { encryptAccessToken, serializeAccessToken } from '@/lib/shopify/crypto';
import type { Document } from 'mongodb';
import { PHASE0_SCOPES, normalizeShopDomain } from '@/lib/shopify/oauth';

export interface ShopifyCollection {
  findOne(filter: Record<string, unknown>): Promise<Document | null>;
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean },
  ): Promise<unknown>;
  deleteOne(filter: Record<string, unknown>): Promise<unknown>;
  findOneAndDelete(filter: Record<string, unknown>): Promise<Document | null>;
}

export interface ShopifyDb {
  collection(name: string): ShopifyCollection;
}

export type InstallPersistResult = 'saved' | 'foreign-shop' | 'org-has-other-shop';

function duplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: unknown }).code === 11000;
}

export async function upsertShopConnection(
  db: ShopifyDb,
  input: {
    orgId: string;
    shopDomain: string;
    shopifyShopId: string;
    accessToken: string;
    encryptionKey: string;
    refreshToken?: string;
    expiresIn?: number;
    refreshTokenExpiresIn?: number;
    now?: Date;
  },
): Promise<InstallPersistResult> {
  const shopDomain = normalizeShopDomain(input.shopDomain);
  if (!shopDomain) return 'foreign-shop';
  const connections = db.collection('shop_connections');
  const byShop = await connections.findOne({ shopDomain });
  if (byShop && byShop.orgId !== input.orgId) return 'foreign-shop';
  const other = await connections.findOne({
    orgId: input.orgId,
    status: 'active',
    shopDomain: { $ne: shopDomain },
  });
  if (other) return 'org-has-other-shop';

  const now = input.now ?? new Date();
  const accessTokenEnc = serializeAccessToken(encryptAccessToken(
    input.accessToken,
    input.orgId,
    shopDomain,
    input.encryptionKey,
    'access',
  ));
  const set: Record<string, unknown> = {
    orgId: input.orgId,
    shopDomain,
    shopifyShopId: input.shopifyShopId,
    accessTokenEnc,
    scopes: [...PHASE0_SCOPES],
    status: 'active',
    installedAt: now,
    lastSyncStatus: 'never',
  };
  const unset: Record<string, ''> = { uninstalledAt: '', lastSyncError: '' };
  if (input.refreshToken) {
    set.refreshTokenEnc = serializeAccessToken(encryptAccessToken(
      input.refreshToken,
      input.orgId,
      shopDomain,
      input.encryptionKey,
      'refresh',
    ));
  } else {
    unset.refreshTokenEnc = '';
  }
  if (input.expiresIn) set.accessTokenExpiresAt = new Date(now.getTime() + input.expiresIn * 1000);
  else unset.accessTokenExpiresAt = '';
  if (input.refreshTokenExpiresIn) {
    set.refreshTokenExpiresAt = new Date(now.getTime() + input.refreshTokenExpiresIn * 1000);
  } else {
    unset.refreshTokenExpiresAt = '';
  }
  await connections.updateOne(
    { shopDomain, orgId: input.orgId },
    { $set: set, $unset: unset },
    { upsert: true },
  );
  return 'saved';
}

/**
 * Persist a rotated token pair after a successful refresh. A replacement
 * refresh token is stored only when Shopify returned one.
 */
export async function persistRefreshedTokens(
  db: ShopifyDb,
  input: {
    orgId: string;
    shopDomain: string;
    accessToken: string;
    refreshToken?: string;
    expiresIn?: number;
    refreshTokenExpiresIn?: number;
    encryptionKey: string;
    now?: Date;
  },
): Promise<void> {
  const shopDomain = normalizeShopDomain(input.shopDomain);
  if (!shopDomain) throw new Error('Invalid shop domain for token persistence');
  const now = input.now ?? new Date();
  const set: Record<string, unknown> = {
    accessTokenEnc: serializeAccessToken(encryptAccessToken(
      input.accessToken, input.orgId, shopDomain, input.encryptionKey, 'access',
    )),
    accessTokenExpiresAt: input.expiresIn
      ? new Date(now.getTime() + input.expiresIn * 1000)
      : new Date(now.getTime() + 24 * 3_600_000),
    updatedAt: now,
  };
  if (input.refreshToken) {
    set.refreshTokenEnc = serializeAccessToken(encryptAccessToken(
      input.refreshToken, input.orgId, shopDomain, input.encryptionKey, 'refresh',
    ));
  }
  if (input.refreshTokenExpiresIn) {
    set.refreshTokenExpiresAt = new Date(now.getTime() + input.refreshTokenExpiresIn * 1000);
  }
  await db.collection('shop_connections').updateOne(
    { shopDomain, orgId: input.orgId },
    { $set: set },
  );
}

export async function enqueueShopifyJob(
  db: ShopifyDb,
  job: {
    orgId: string;
    shopDomain: string;
    type: 'shopify/bootstrap-sync' | 'shopify/webhook.received';
    topic?: string;
    webhookId?: string;
    productId?: string;
    orderId?: string;
    now?: Date;
  },
): Promise<void> {
  await db.collection('shopify_jobs').insertOne({
    orgId: job.orgId,
    shopDomain: job.shopDomain,
    type: job.type,
    topic: job.topic,
    webhookId: job.webhookId,
    productId: job.productId,
    orderId: job.orderId,
    status: 'queued',
    attempts: 0,
    createdAt: job.now ?? new Date(),
  });
}

export async function revokeShopConnection(db: ShopifyDb, shopDomain: string, now = new Date()): Promise<void> {
  await db.collection('shop_connections').updateOne(
    { shopDomain },
    {
      $set: {
        status: 'uninstalled',
        uninstalledAt: now,
        accessTokenEnc: 'revoked',
        refreshTokenEnc: 'revoked',
        lastSyncStatus: 'unhealthy',
      },
    },
  );
}

/** Returns false when this shop already stored the webhook id. */
export async function claimWebhookReceipt(
  db: ShopifyDb,
  receipt: { shopDomain: string; webhookId: string; topic: string; receivedAt?: Date },
): Promise<boolean> {
  try {
    await db.collection('webhook_receipts').insertOne({
      shopDomain: receipt.shopDomain,
      webhookId: receipt.webhookId,
      topic: receipt.topic,
      receivedAt: receipt.receivedAt ?? new Date(),
    });
    return true;
  } catch (error) {
    if (duplicateKey(error)) return false;
    throw error;
  }
}

export async function releaseWebhookReceipt(
  db: ShopifyDb,
  shopDomain: string,
  webhookId: string,
): Promise<void> {
  await db.collection('webhook_receipts').deleteOne({ shopDomain, webhookId });
}

export async function orgIdForShop(db: ShopifyDb, shopDomain: string): Promise<string | null> {
  const connection = await db.collection('shop_connections').findOne({ shopDomain, status: 'active' });
  return typeof connection?.orgId === 'string' ? connection.orgId : null;
}
