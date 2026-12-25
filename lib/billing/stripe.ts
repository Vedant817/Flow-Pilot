import { createHmac, timingSafeEqual } from 'crypto';

export class StripeConfigurationError extends Error {}

export interface StripeConfig {
  secretKey: string;
  webhookSecret?: string;
  priceId?: string;
  appUrl: string;
}

export function readStripeConfig(): StripeConfig {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim() ?? '';
  if (!secretKey) throw new StripeConfigurationError('STRIPE_SECRET_KEY is required');
  const appUrl = process.env.NEXT_PUBLIC_APP_URL?.trim() || '';
  if (!appUrl) throw new StripeConfigurationError('NEXT_PUBLIC_APP_URL is required');
  return {
    secretKey,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET?.trim() || undefined,
    priceId: process.env.STRIPE_PRICE_PRO_INR?.trim() || undefined,
    appUrl: appUrl.replace(/\/$/, ''),
  };
}

export type StripeFetch = (url: string, init: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

function formBody(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

async function stripePost<T>(
  fetchFn: StripeFetch,
  config: StripeConfig,
  path: string,
  params: Record<string, string>,
): Promise<T> {
  const response = await fetchFn(`https://api.stripe.com${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.secretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: formBody(params),
  });
  const payload = (await response.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!response.ok) {
    throw new Error(payload.error?.message?.slice(0, 200) || `Stripe request failed (${response.status})`);
  }
  return payload;
}

export async function createStripeCustomer(
  fetchFn: StripeFetch,
  config: StripeConfig,
  input: { orgId: string; email?: string },
): Promise<string> {
  const customer = await stripePost<{ id: string }>(fetchFn, config, '/v1/customers', {
    'metadata[orgId]': input.orgId,
    ...(input.email ? { email: input.email } : {}),
  });
  return customer.id;
}

export async function createCheckoutSession(
  fetchFn: StripeFetch,
  config: StripeConfig,
  input: { orgId: string; customerId: string },
): Promise<string> {
  if (!config.priceId) throw new StripeConfigurationError('STRIPE_PRICE_PRO_INR is required');
  const session = await stripePost<{ url?: string }>(fetchFn, config, '/v1/checkout/sessions', {
    mode: 'subscription',
    customer: input.customerId,
    'line_items[0][price]': config.priceId,
    'line_items[0][quantity]': '1',
    success_url: `${config.appUrl}/settings?billing=success`,
    cancel_url: `${config.appUrl}/settings?billing=cancelled`,
    'metadata[orgId]': input.orgId,
    'subscription_data[metadata][orgId]': input.orgId,
  });
  if (!session.url) throw new Error('Stripe checkout returned no URL');
  return session.url;
}

export async function createPortalSession(
  fetchFn: StripeFetch,
  config: StripeConfig,
  customerId: string,
): Promise<string> {
  const session = await stripePost<{ url?: string }>(fetchFn, config, '/v1/billing_portal/sessions', {
    customer: customerId,
    return_url: `${config.appUrl}/settings`,
  });
  if (!session.url) throw new Error('Stripe portal returned no URL');
  return session.url;
}

export async function fetchSubscription(
  fetchFn: StripeFetch,
  config: StripeConfig,
  subscriptionId: string,
): Promise<{ current_period_end?: number; status?: string } | null> {
  const response = await fetchFn(
    `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
    { headers: { authorization: `Bearer ${config.secretKey}` } },
  );
  if (!response.ok) return null;
  return (await response.json().catch(() => null)) as { current_period_end?: number; status?: string } | null;
}

/** Verify `stripe-signature: t=...,v1=...` over the raw body (spec §14 L2). */
export function verifyStripeSignature(
  rawBody: Buffer,
  signatureHeader: string | null,
  secret: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): boolean {
  if (!secret || !signatureHeader || signatureHeader.length > 2048) return false;
  let timestamp: string | null = null;
  let expected: string | null = null;
  for (const part of signatureHeader.split(',')) {
    const [key, value] = part.split('=', 2);
    if (key === 't') timestamp = value;
    if (key === 'v1') expected = value;
  }
  if (!timestamp || !expected || !/^\d+$/.test(timestamp)) return false;
  const age = Math.abs(nowSeconds - Number(timestamp));
  if (age > toleranceSeconds) return false;
  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const digest = createHmac('sha256', secret).update(signedPayload).digest('hex');
  const a = Buffer.from(digest);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
