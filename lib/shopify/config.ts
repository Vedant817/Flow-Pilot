import { PHASE0_SCOPES } from '@/lib/shopify/oauth';

export class ShopifyConfigurationError extends Error {}

/** Locked Admin API version from the Phase 0 contract. */
export const SHOPIFY_API_VERSION = '2026-07';

export interface ShopifyConfig {
  apiKey: string;
  apiSecret: string;
  apiVersion: string;
  scopes: readonly string[];
  redirectUri: string;
  appUrl: string;
}

function required(name: string, value: string | undefined): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) throw new ShopifyConfigurationError(`${name} is required`);
  return trimmed;
}

/**
 * Phase 0 credentials. `TOKEN_ENCRYPTION_KEY` is preferred; the existing
 * integration key is accepted so a second secret is not required before the
 * first shop can connect.
 */
export function shopifyEncryptionKey(): string {
  return process.env.TOKEN_ENCRYPTION_KEY?.trim()
    || process.env.INTEGRATION_ENCRYPTION_KEY?.trim()
    || '';
}

export function readShopifyConfig(): ShopifyConfig {
  const apiKey = required('SHOPIFY_API_KEY', process.env.SHOPIFY_API_KEY);
  const apiSecret = required('SHOPIFY_API_SECRET', process.env.SHOPIFY_API_SECRET);
  const appUrl = required('NEXT_PUBLIC_APP_URL', process.env.NEXT_PUBLIC_APP_URL);
  const version = process.env.SHOPIFY_API_VERSION?.trim() || SHOPIFY_API_VERSION;
  if (version !== SHOPIFY_API_VERSION) {
    throw new ShopifyConfigurationError(`SHOPIFY_API_VERSION must be ${SHOPIFY_API_VERSION}`);
  }
  const configuredScopes = process.env.SHOPIFY_SCOPES?.trim();
  if (configuredScopes && configuredScopes !== PHASE0_SCOPES.join(',')) {
    throw new ShopifyConfigurationError('SHOPIFY_SCOPES must be the locked Phase 0 read scopes');
  }
  let redirect: URL;
  try {
    redirect = new URL('/api/shopify/callback', appUrl);
  } catch {
    throw new ShopifyConfigurationError('NEXT_PUBLIC_APP_URL must be an absolute URL');
  }
  if (process.env.NODE_ENV === 'production' && redirect.protocol !== 'https:') {
    throw new ShopifyConfigurationError('NEXT_PUBLIC_APP_URL must be https in production');
  }
  return {
    apiKey,
    apiSecret,
    apiVersion: version,
    scopes: PHASE0_SCOPES,
    redirectUri: redirect.toString(),
    appUrl: redirect.origin,
  };
}
