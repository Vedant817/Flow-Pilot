import {
  createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual,
} from 'crypto';

export const SHOPIFY_OAUTH_COOKIE = 'flowpilot_shopify_oauth';
export const SHOPIFY_OAUTH_TTL_MS = 600_000;

export class ShopifyCryptoError extends Error {}

export interface ShopifyOAuthContext {
  orgId: string;
  userId: string;
  shopDomain: string;
}

interface ShopifyOAuthState extends ShopifyOAuthContext {
  issuedAt: number;
  nonce: string;
}

export interface EncryptedAccessToken {
  version: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

function encryptionKey(encoded: string): Buffer {
  const key = Buffer.from(encoded, 'base64');
  if (!encoded || key.length !== 32 || key.toString('base64') !== encoded) {
    throw new ShopifyCryptoError('A canonical base64-encoded 32-byte token encryption key is required');
  }
  return key;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function stateSignature(payload: string, key: string): string {
  return createHmac('sha256', encryptionKey(key))
    .update(`flowpilot:shopify-oauth:v1:${payload}`)
    .digest('base64url');
}

export function createShopifyOAuthState(
  context: ShopifyOAuthContext,
  key: string,
  now = Date.now(),
): string {
  const payload = Buffer.from(JSON.stringify({
    ...context,
    issuedAt: now,
    nonce: randomBytes(32).toString('base64url'),
  })).toString('base64url');
  return `${payload}.${stateSignature(payload, key)}`;
}

export function verifyShopifyOAuthState(
  state: string,
  cookie: string,
  context: ShopifyOAuthContext,
  key: string,
  now = Date.now(),
): ShopifyOAuthState {
  const invalid = () => new ShopifyCryptoError('Invalid Shopify OAuth state; restart the connection');
  if (!state || state.length > 4096 || !safeEqual(state, cookie)) throw invalid();
  const parts = state.split('.');
  if (parts.length !== 2 || !safeEqual(parts[1], stateSignature(parts[0], key))) throw invalid();
  let parsed: ShopifyOAuthState;
  try {
    parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!parsed
    || parsed.orgId !== context.orgId
    || parsed.userId !== context.userId
    || parsed.shopDomain !== context.shopDomain
    || typeof parsed.issuedAt !== 'number'
    || !Number.isFinite(parsed.issuedAt)
    || parsed.issuedAt > now
    || now - parsed.issuedAt > SHOPIFY_OAUTH_TTL_MS
    || typeof parsed.nonce !== 'string'
    || !/^[A-Za-z0-9_-]{43}$/.test(parsed.nonce)) {
    throw invalid();
  }
  return parsed;
}

export function encryptAccessToken(
  token: string,
  orgId: string,
  shopDomain: string,
  key: string,
  purpose: 'access' | 'refresh' = 'access',
): EncryptedAccessToken {
  if (!token || !orgId || !shopDomain) {
    throw new ShopifyCryptoError('Access token, workspace and shop are required');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(key), iv);
  cipher.setAAD(Buffer.from(`shopify:${purpose}:${orgId}:${shopDomain}:v1`));
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptAccessToken(
  token: EncryptedAccessToken,
  orgId: string,
  shopDomain: string,
  key: string,
  purpose: 'access' | 'refresh' = 'access',
): string {
  if (token.version !== 1) throw new ShopifyCryptoError('Unsupported credential version');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(key), Buffer.from(token.iv, 'base64'));
  decipher.setAAD(Buffer.from(`shopify:${purpose}:${orgId}:${shopDomain}:v1`));
  decipher.setAuthTag(Buffer.from(token.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(token.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function serializeAccessToken(token: EncryptedAccessToken): string {
  return JSON.stringify(token);
}

/** Shopify signs the OAuth callback query with the app secret (hex HMAC-SHA256). */
export function verifyShopifyOAuthQueryHmac(
  params: URLSearchParams,
  secret: string,
  nowMs = Date.now(),
): boolean {
  const hmac = params.get('hmac') ?? '';
  if (!secret || !/^[0-9a-f]{64}$/i.test(hmac)) return false;
  const timestamp = Number(params.get('timestamp'));
  if (!Number.isInteger(timestamp)) return false;
  const ageMs = nowMs - timestamp * 1000;
  if (ageMs > SHOPIFY_OAUTH_TTL_MS || ageMs < -60_000) return false;
  const message = [...params.entries()]
    .filter(([name]) => name !== 'hmac')
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  const digest = createHmac('sha256', secret).update(message).digest('hex');
  return safeEqual(digest.toLowerCase(), hmac.toLowerCase());
}

/** Webhook HMAC is base64(HMAC-SHA256(rawBody, app secret)), compared on the decoded bytes. */
export function verifyShopifyWebhookHmac(
  rawBody: Buffer,
  header: string | null,
  secret: string,
): boolean {
  if (!secret || !header || header.length > 512 || !/^[A-Za-z0-9+/]+=*$/.test(header)) return false;
  const provided = Buffer.from(header, 'base64');
  const digest = createHmac('sha256', secret).update(rawBody).digest();
  return provided.length === digest.length && timingSafeEqual(provided, digest);
}
