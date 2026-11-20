import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { ShopifyConfigurationError, readShopifyConfig, shopifyEncryptionKey } from '@/lib/shopify/config';
import {
  SHOPIFY_OAUTH_COOKIE, SHOPIFY_OAUTH_TTL_MS, ShopifyCryptoError, createShopifyOAuthState,
} from '@/lib/shopify/crypto';
import { buildAuthorizeUrl, normalizeShopDomain } from '@/lib/shopify/oauth';

export async function GET(req: NextRequest) {
  try {
    const auth = await requireCapability('admin.shopify.connect');
    const shop = normalizeShopDomain(req.nextUrl.searchParams.get('shop'));
    if (!shop) {
      return NextResponse.json(
        { error: 'A valid *.myshopify.com shop domain is required' },
        { status: 400 },
      );
    }
    const config = readShopifyConfig();
    const state = createShopifyOAuthState(
      { orgId: auth.orgId, userId: auth.userId, shopDomain: shop },
      shopifyEncryptionKey(),
    );
    const conn = await dbConnect();
    await conn.connection.db!.collection<{
      _id: string;
      orgId: string;
      userId: string;
      shopDomain: string;
      provider: 'shopify';
      expiresAt: Date;
    }>('oauth_states').insertOne({
      _id: createHash('sha256').update(state).digest('hex'),
      orgId: auth.orgId,
      userId: auth.userId,
      shopDomain: shop,
      provider: 'shopify',
      expiresAt: new Date(Date.now() + SHOPIFY_OAUTH_TTL_MS),
    });
    const response = NextResponse.redirect(buildAuthorizeUrl(config, shop, state), 302);
    response.cookies.set(SHOPIFY_OAUTH_COOKIE, state, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/api/shopify',
      maxAge: SHOPIFY_OAUTH_TTL_MS / 1000,
    });
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof ShopifyConfigurationError || error instanceof ShopifyCryptoError) {
      return NextResponse.json({ error: 'Shopify configuration is incomplete' }, { status: 503 });
    }
    console.error('Shopify install failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Could not start Shopify connection' }, { status: 500 });
  }
}
