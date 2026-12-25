import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import {
  claimWebhookReceipt, enqueueShopifyJob, orgIdForShop, releaseWebhookReceipt, revokeShopConnection,
  type ShopifyDb,
} from '@/lib/shopify/connection';
import { verifyShopifyWebhookHmac } from '@/lib/shopify/crypto';
import { PHASE0_WEBHOOK_TOPICS, normalizeShopDomain } from '@/lib/shopify/oauth';

const TOPICS = new Set<string>(PHASE0_WEBHOOK_TOPICS);
/** Mandatory App Store privacy topics; customer topics ack without a job. */
const CUSTOMER_TOPICS = new Set(['customers/data_request', 'customers/redact']);
const ORG_DATA_COLLECTIONS = [
  'flowpoint_inventory',
  'flowpoint_orders',
  'action_events',
  'sync_cursors',
  'shopify_jobs',
  'scoreboard_recompute_requests',
] as const;
const MAX_BODY_BYTES = 1_000_000;

function secret(): string {
  return process.env.SHOPIFY_API_SECRET?.trim() ?? '';
}

export async function POST(req: NextRequest) {
  const apiSecret = secret();
  if (!apiSecret) {
    return NextResponse.json({ error: 'Shopify webhook configuration is incomplete' }, { status: 503 });
  }
  const raw = Buffer.from(await req.arrayBuffer());
  if (raw.length > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }
  if (!verifyShopifyWebhookHmac(raw, req.headers.get('x-shopify-hmac-sha256'), apiSecret)) {
    return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
  }

  const shop = normalizeShopDomain(req.headers.get('x-shopify-shop-domain'));
  const webhookId = req.headers.get('x-shopify-webhook-id')?.trim() ?? '';
  const topic = req.headers.get('x-shopify-topic')?.trim() ?? '';
  if (!shop || !webhookId || webhookId.length > 200 || !topic || topic.length > 120) {
    return NextResponse.json({ error: 'Webhook identity is incomplete' }, { status: 400 });
  }

  let productId: string | undefined;
  let orderId: string | undefined;
  try {
    const payload = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    const asId = (value: unknown): string | undefined =>
      typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : typeof value === 'string' && /^\d+$/.test(value)
          ? value
          : undefined;
    productId = asId(payload.product_id) ?? asId(payload.id);
    orderId = topic.startsWith('orders/') ? asId(payload.id) : undefined;
    if (topic.startsWith('products/') || topic === 'inventory_levels/update') orderId = undefined;
    if (topic.startsWith('orders/')) productId = undefined;
  } catch {
    // A malformed body still claims the receipt; the worker refetches by topic.
  }

  try {
    const conn = await dbConnect();
    const db = conn.connection.db! as unknown as ShopifyDb;
    if (topic === 'app/uninstalled') await revokeShopConnection(db, shop);
    const claimed = await claimWebhookReceipt(db, { shopDomain: shop, webhookId, topic });
    if (!claimed) return NextResponse.json({ ok: true });
    // Flow Point stores no customer PII (thin orders only), so customer
    // privacy topics are receipted and acknowledged without a sync job.
    if (CUSTOMER_TOPICS.has(topic)) return NextResponse.json({ ok: true });
    if (topic === 'shop/redact') {
      const native = conn.connection.db!;
      const connection = await native.collection('shop_connections').findOne({ shopDomain: shop });
      const orgId = typeof connection?.orgId === 'string' ? connection.orgId : null;
      if (orgId) {
        for (const name of ORG_DATA_COLLECTIONS) {
          await native.collection(name).deleteMany({ orgId });
        }
        await native.collection('oauth_states').deleteMany({ orgId, shopDomain: shop });
      }
      await native.collection('shop_connections').deleteMany({ shopDomain: shop });
      return NextResponse.json({ ok: true });
    }
    if (topic !== 'app/uninstalled' && TOPICS.has(topic)) {
      const orgId = await orgIdForShop(db, shop);
      if (orgId) {
        try {
          await enqueueShopifyJob(db, {
            orgId,
            shopDomain: shop,
            type: 'shopify/webhook.received',
            topic,
            webhookId,
            productId,
            orderId,
          });
        } catch (error) {
          await releaseWebhookReceipt(db, shop, webhookId);
          throw error;
        }
      }
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('Shopify webhook failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Webhook could not be recorded' }, { status: 500 });
  }
}
