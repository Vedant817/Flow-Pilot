import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import {
  fetchSubscription,
  readStripeConfig,
  verifyStripeSignature,
  type StripeFetch,
} from '@/lib/billing/stripe';
import { captureEvent } from '@/lib/analytics/posthog';

interface StripeEvent {
  id?: string;
  type?: string;
  data?: {
    object?: {
      id?: unknown;
      customer?: unknown;
      subscription?: unknown;
      client_reference_id?: unknown;
      metadata?: Record<string, unknown>;
      [key: string]: unknown;
    };
  };
}

export async function POST(req: NextRequest) {
  let config;
  try {
    config = readStripeConfig();
  } catch {
    return NextResponse.json({ error: 'Stripe webhook is not configured' }, { status: 503 });
  }
  if (!config.webhookSecret) {
    return NextResponse.json({ error: 'Stripe webhook is not configured' }, { status: 503 });
  }

  const raw = Buffer.from(await req.arrayBuffer());
  if (!verifyStripeSignature(raw, req.headers.get('stripe-signature'), config.webhookSecret)) {
    return NextResponse.json({ error: 'Invalid Stripe signature' }, { status: 401 });
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(raw.toString('utf8')) as StripeEvent;
  } catch {
    return NextResponse.json({ error: 'Invalid webhook payload' }, { status: 400 });
  }

  const object = event.data?.object ?? {};
  const orgId =
    (typeof object.metadata?.orgId === 'string' && object.metadata.orgId) ||
    (typeof object.client_reference_id === 'string' && object.client_reference_id) ||
    null;
  const customerId = typeof object.customer === 'string' ? object.customer : undefined;
  const subscriptionId = typeof object.subscription === 'string'
    ? object.subscription
    : typeof object.id === 'string' && event.type?.startsWith('customer.subscription.')
      ? object.id
      : undefined;

  try {
    const conn = await dbConnect();
    const db = conn.connection.db!;
    const now = new Date();

    if (event.type === 'checkout.session.completed' && orgId) {
      let periodEnd: Date | undefined;
      if (subscriptionId) {
        const sub = await fetchSubscription(fetch as unknown as StripeFetch, config, subscriptionId).catch(() => null);
        if (sub?.current_period_end) periodEnd = new Date(sub.current_period_end * 1000);
      }
      await db.collection('org_billing').updateOne(
        { orgId },
        {
          $set: {
            orgId,
            plan: 'pro',
            status: 'active',
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            currentPeriodEnd: periodEnd,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
      await captureEvent('pro_subscribed', orgId, { plan: 'pro', subscriptionId });
    } else if (event.type === 'customer.subscription.updated' && orgId) {
      const status = String(object.status ?? '');
      await db.collection('org_billing').updateOne(
        { orgId },
        {
          $set: {
            orgId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: subscriptionId,
            status: status === 'active' || status === 'trialing' ? 'active' : status === 'past_due' ? 'past_due' : 'canceled',
            currentPeriodEnd: typeof object.current_period_end === 'number'
              ? new Date(object.current_period_end * 1000)
              : undefined,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
    } else if (event.type === 'customer.subscription.deleted' && orgId) {
      await db.collection('org_billing').updateOne(
        { orgId },
        { $set: { status: 'canceled', plan: 'free', updatedAt: now } },
        { upsert: true },
      );
    } else if (event.type === 'invoice.payment_failed' && orgId) {
      await db.collection('org_billing').updateOne(
        { orgId },
        { $set: { status: 'past_due', updatedAt: now } },
        { upsert: true },
      );
    }
  } catch (error) {
    console.error('Stripe webhook failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Webhook could not be recorded' }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
