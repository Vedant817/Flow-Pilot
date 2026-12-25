/** @jest-environment node */
jest.unmock('mongodb');
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';
import { verifyStripeSignature } from '../lib/billing/stripe';
import { POST as checkout } from '../app/api/billing/checkout/route';
import { POST as stripeWebhook } from '../app/api/webhooks/stripe/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
process.env.STRIPE_PRICE_PRO_INR = 'price_pro';
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
delete process.env.NEXT_PUBLIC_POSTHOG_KEY;

function sign(body: string, secret = 'whsec_test', t = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('Stripe signature verification', () => {
  test('accepts a valid signature and rejects tampering/staleness', () => {
    const body = Buffer.from('{"id":"evt_1"}');
    const header = sign(body.toString());
    expect(verifyStripeSignature(body, header, 'whsec_test')).toBe(true);
    expect(verifyStripeSignature(Buffer.from('{"id":"evt_2"}'), header, 'whsec_test')).toBe(false);
    expect(verifyStripeSignature(body, header, 'whsec_other')).toBe(false);
    const stale = sign(body.toString(), 'whsec_test', Math.floor(Date.now() / 1000) - 3600);
    expect(verifyStripeSignature(body, stale, 'whsec_test')).toBe(false);
    expect(verifyStripeSignature(body, null, 'whsec_test')).toBe(false);
  });
});

function setupBillingDb(existing: any = null) {
  const updates: any[] = [];
  let billing = existing;
  const db = {
    collection: (name: string) => {
      if (name !== 'org_billing') throw new Error(`Unexpected collection ${name}`);
      return {
        findOne: async () => billing,
        updateOne: async (filter: any, update: any, opts?: any) => {
          updates.push({ filter, ...update, opts });
          billing = { ...(billing ?? {}), ...update.$set };
          return { modifiedCount: 1 };
        },
      };
    },
  };
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db } });
  return { updates, getBilling: () => billing };
}

function mockStripeFetch() {
  const calls: string[] = [];
  global.fetch = jest.fn(async (url: string) => {
    calls.push(String(url));
    if (String(url).includes('/v1/customers')) {
      return { ok: true, status: 200, json: async () => ({ id: 'cus_123' }) } as Response;
    }
    if (String(url).includes('/v1/checkout/sessions')) {
      return { ok: true, status: 200, json: async () => ({ url: 'https://checkout.stripe.test/sess_1' }) } as Response;
    }
    if (String(url).includes('/v1/subscriptions/')) {
      return { ok: true, status: 200, json: async () => ({ current_period_end: 1798765432, status: 'active' }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  }) as never;
  return calls;
}

beforeEach(() => {
  jest.clearAllMocks();
  (requireCapability as jest.Mock).mockResolvedValue({
    orgId: 'org_a', userId: 'user-a', email: 'ops@acme.example', role: 'admin',
  });
});

test('checkout creates a customer once, stores it, and returns the session URL', async () => {
  const { getBilling } = setupBillingDb(null);
  mockStripeFetch();
  const response = await checkout(new NextRequest('https://app.example/api/billing/checkout', { method: 'POST' }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ url: 'https://checkout.stripe.test/sess_1' });
  expect(getBilling()).toMatchObject({ orgId: 'org_a', stripeCustomerId: 'cus_123' });
});

test('checkout denies non-admins before billing work', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Missing permission: admin:operate', 403));
  const response = await checkout(new NextRequest('https://app.example/api/billing/checkout', { method: 'POST' }));
  expect(response.status).toBe(403);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('webhook rejects a bad signature before touching the database', async () => {
  setupBillingDb(null);
  const body = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed', data: { object: { metadata: { orgId: 'org_a' }, customer: 'cus_123', subscription: 'sub_1' } } });
  const request = new NextRequest('https://app.example/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': 't=1,v1=bad' },
    body,
  });
  expect((await stripeWebhook(request)).status).toBe(401);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('checkout.session.completed activates Pro for the metadata org', async () => {
  const { getBilling } = setupBillingDb({ orgId: 'org_a', plan: 'free', status: 'none' });
  mockStripeFetch();
  const body = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed', data: { object: { metadata: { orgId: 'org_a' }, customer: 'cus_123', subscription: 'sub_1' } } });
  const request = new NextRequest('https://app.example/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': sign(body) },
    body,
  });
  expect((await stripeWebhook(request)).status).toBe(200);
  expect(getBilling()).toMatchObject({ plan: 'pro', status: 'active', stripeCustomerId: 'cus_123', stripeSubscriptionId: 'sub_1' });
  expect(getBilling().currentPeriodEnd).toEqual(new Date(1798765432 * 1000));
});

test('subscription.deleted downgrades the workspace to Free', async () => {
  const { getBilling } = setupBillingDb({ orgId: 'org_a', plan: 'pro', status: 'active' });
  mockStripeFetch();
  const body = JSON.stringify({ id: 'evt_2', type: 'customer.subscription.deleted', data: { object: { id: 'sub_1', metadata: { orgId: 'org_a' } } } });
  const request = new NextRequest('https://app.example/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': sign(body) },
    body,
  });
  expect((await stripeWebhook(request)).status).toBe(200);
  expect(getBilling()).toMatchObject({ plan: 'free', status: 'canceled' });
});
