import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { enqueueShopifyJob, upsertShopConnection, type ShopifyDb } from '@/lib/shopify/connection';
import { ShopifyConfigurationError, readShopifyConfig, shopifyEncryptionKey } from '@/lib/shopify/config';
import {
  SHOPIFY_OAUTH_COOKIE, ShopifyCryptoError, verifyShopifyOAuthQueryHmac, verifyShopifyOAuthState,
} from '@/lib/shopify/crypto';
import { exchangeOfflineToken, normalizeShopDomain, type ShopifyHttp } from '@/lib/shopify/oauth';
import { captureEvent } from '@/lib/analytics/posthog';

function finish(status: 'ok' | 'error', appUrl: string) {
  const target = new URL('/connect', appUrl);
  target.searchParams.set('status', status);
  const response = NextResponse.redirect(target, 302);
  response.cookies.set(SHOPIFY_OAUTH_COOKIE, '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/shopify',
    maxAge: 0,
  });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export async function GET(req: NextRequest) {
  let appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || req.nextUrl.origin;
  try {
    const auth = await requireCapability('admin.shopify.connect');
    const config = readShopifyConfig();
    appUrl = config.appUrl;
    const key = shopifyEncryptionKey();
    const params = req.nextUrl.searchParams;
    const shop = normalizeShopDomain(params.get('shop'));
    const state = params.get('state') ?? '';
    if (!shop) return finish('error', appUrl);
    verifyShopifyOAuthState(
      state,
      req.cookies.get(SHOPIFY_OAUTH_COOKIE)?.value ?? '',
      { orgId: auth.orgId, userId: auth.userId, shopDomain: shop },
      key,
    );
    if (!verifyShopifyOAuthQueryHmac(params, config.apiSecret)) return finish('error', appUrl);

    const conn = await dbConnect();
    const db = conn.connection.db! as unknown as ShopifyDb;
    const consumed = await db.collection('oauth_states').findOneAndDelete({
      _id: createHash('sha256').update(state).digest('hex'),
      orgId: auth.orgId,
      userId: auth.userId,
      shopDomain: shop,
      provider: 'shopify',
      expiresAt: { $gt: new Date() },
    });
    if (!consumed || params.has('error') || !params.get('code')) return finish('error', appUrl);

    const byShop = await db.collection('shop_connections').findOne({ shopDomain: shop });
    if (byShop && byShop.orgId !== auth.orgId) return finish('error', appUrl);
    const other = await db.collection('shop_connections').findOne({
      orgId: auth.orgId,
      status: 'active',
      shopDomain: { $ne: shop },
    });
    if (other) return finish('error', appUrl);

    const http = fetch as unknown as ShopifyHttp;
    const exchanged = await exchangeOfflineToken(http, config, shop, params.get('code') ?? '');
    if (!exchanged) return finish('error', appUrl);
    const saved = await upsertShopConnection(db, {
      orgId: auth.orgId,
      shopDomain: shop,
      shopifyShopId: exchanged.shopifyShopId,
      accessToken: exchanged.accessToken,
      refreshToken: exchanged.refreshToken,
      expiresIn: exchanged.expiresIn,
      refreshTokenExpiresIn: exchanged.refreshTokenExpiresIn,
      encryptionKey: key,
    });
    if (saved !== 'saved') return finish('error', appUrl);
    await enqueueShopifyJob(db, {
      orgId: auth.orgId,
      shopDomain: shop,
      type: 'shopify/bootstrap-sync',
    });
    await captureEvent('shop_connected', auth.orgId, { shopDomain: shop });
    return finish('ok', appUrl);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof ShopifyConfigurationError || error instanceof ShopifyCryptoError) {
      if (error instanceof ShopifyCryptoError) return finish('error', appUrl);
      return NextResponse.json({ error: 'Shopify configuration is incomplete' }, { status: 503 });
    }
    console.error('Shopify callback failed', error instanceof Error ? error.name : 'UnknownError');
    return finish('error', appUrl);
  }
}
