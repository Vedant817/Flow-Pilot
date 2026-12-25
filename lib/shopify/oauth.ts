import type { ShopifyConfig } from '@/lib/shopify/config';

/** Phase 0 is read-only. Write scopes are a later contract change. */
export const PHASE0_SCOPES = [
  'read_products',
  'read_inventory',
  'read_orders',
  'read_locations',
] as const;

export const PHASE0_WEBHOOK_TOPICS = [
  'app/uninstalled',
  'shop/update',
  'products/update',
  'products/delete',
  'inventory_levels/update',
  'orders/create',
  'orders/updated',
  'orders/cancelled',
] as const;

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function normalizeShopDomain(input: string | null | undefined): string | null {
  if (!input) return null;
  const value = input.trim().toLowerCase();
  if (value.length > 255 || !SHOP_DOMAIN.test(value)) return null;
  return value;
}

export function scopesArePhase0(granted: string | undefined): boolean {
  const got = new Set((granted ?? '').split(/[,\s]+/).filter(Boolean));
  return got.size === PHASE0_SCOPES.length && PHASE0_SCOPES.every((scope) => got.has(scope));
}

export function buildAuthorizeUrl(config: ShopifyConfig, shopDomain: string, state: string): string {
  const shop = normalizeShopDomain(shopDomain);
  if (!shop) throw new Error('Authorize URL requires a myshopify.com domain');
  const url = new URL(`https://${shop}/admin/oauth/authorize`);
  url.searchParams.set('client_id', config.apiKey);
  url.searchParams.set('scope', config.scopes.join(','));
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('state', state);
  return url.toString();
}

export interface ShopifyHttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type ShopifyHttp = (url: string, init: RequestInit) => Promise<ShopifyHttpResponse>;

function positiveSeconds(value: unknown): number | undefined {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export interface OfflineTokenResult {
  accessToken: string;
  scope: string;
  shopifyShopId: string;
  refreshToken?: string;
  expiresIn?: number;
  refreshTokenExpiresIn?: number;
}

export async function exchangeOfflineToken(
  http: ShopifyHttp,
  config: ShopifyConfig,
  shopDomain: string,
  code: string,
): Promise<OfflineTokenResult | null> {
  const shop = normalizeShopDomain(shopDomain);
  if (!shop || !code || code.length > 512) return null;
  const tokenResponse = await http(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      client_id: config.apiKey,
      client_secret: config.apiSecret,
      code,
      // Shopify CLI docs: new apps must request expiring offline tokens.
      expiring: '1',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokenResponse.ok) return null;
  const tokenBody = await tokenResponse.json() as {
    access_token?: unknown;
    scope?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    refresh_token_expires_in?: unknown;
  };
  if (typeof tokenBody.access_token !== 'string' || !tokenBody.access_token) return null;
  if (typeof tokenBody.scope !== 'string' || !scopesArePhase0(tokenBody.scope)) return null;
  const refreshToken = typeof tokenBody.refresh_token === 'string' && tokenBody.refresh_token
    ? tokenBody.refresh_token
    : undefined;
  const expiresIn = positiveSeconds(tokenBody.expires_in);
  const refreshTokenExpiresIn = positiveSeconds(tokenBody.refresh_token_expires_in);

  const shopResponse = await http(`https://${shop}/admin/api/${config.apiVersion}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Shopify-Access-Token': tokenBody.access_token,
    },
    body: JSON.stringify({ query: 'query FlowPointShop { shop { id } }' }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!shopResponse.ok) return null;
  const shopBody = await shopResponse.json() as { data?: { shop?: { id?: unknown } } };
  const shopifyShopId = shopBody.data?.shop?.id;
  if (typeof shopifyShopId !== 'string' || !/^gid:\/\/shopify\/Shop\/\d+$/.test(shopifyShopId)) {
    return null;
  }
  return {
    accessToken: tokenBody.access_token,
    scope: tokenBody.scope,
    shopifyShopId,
    refreshToken,
    expiresIn,
    refreshTokenExpiresIn,
  };
}

export interface RefreshedOfflineToken {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  refreshTokenExpiresIn?: number;
}

/**
 * Exchange a refresh token for a new access token (expiring offline tokens).
 * Shopify rotates the refresh token on each refresh; the caller must persist
 * any returned replacement refresh token before using the access token.
 */
export async function refreshOfflineToken(
  http: ShopifyHttp,
  config: ShopifyConfig,
  shopDomain: string,
  refreshToken: string,
): Promise<RefreshedOfflineToken | null> {
  const shop = normalizeShopDomain(shopDomain);
  if (!shop || !refreshToken || refreshToken.length > 512) return null;
  const tokenResponse = await http(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: config.apiKey,
      client_secret: config.apiSecret,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokenResponse.ok) return null;
  const tokenBody = await tokenResponse.json() as {
    access_token?: unknown;
    scope?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    refresh_token_expires_in?: unknown;
  };
  if (typeof tokenBody.access_token !== 'string' || !tokenBody.access_token) return null;
  if (typeof tokenBody.scope === 'string' && tokenBody.scope && !scopesArePhase0(tokenBody.scope)) {
    return null;
  }
  return {
    accessToken: tokenBody.access_token,
    refreshToken: typeof tokenBody.refresh_token === 'string' && tokenBody.refresh_token
      ? tokenBody.refresh_token
      : undefined,
    expiresIn: positiveSeconds(tokenBody.expires_in),
    refreshTokenExpiresIn: positiveSeconds(tokenBody.refresh_token_expires_in),
  };
}
