import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import {
  StripeConfigurationError,
  createCheckoutSession,
  createStripeCustomer,
  readStripeConfig,
  type StripeFetch,
} from '@/lib/billing/stripe';

export async function POST(_req: NextRequest) {
  void _req;
  try {
    const ctx = await requireCapability('tenant.billing.manage');
    let config;
    try {
      config = readStripeConfig();
    } catch {
      return NextResponse.json({ error: 'Billing is not configured' }, { status: 503 });
    }

    const conn = await dbConnect();
    const db = conn.connection.db!;
    const fetchFn = fetch as unknown as StripeFetch;

    let billing = await db.collection('org_billing').findOne({ orgId: ctx.orgId });
    let customerId = billing?.stripeCustomerId as string | undefined;
    if (!customerId) {
      customerId = await createStripeCustomer(fetchFn, config, {
        orgId: ctx.orgId,
        email: ctx.email,
      });
      await db.collection('org_billing').updateOne(
        { orgId: ctx.orgId },
        {
          $set: {
            orgId: ctx.orgId,
            stripeCustomerId: customerId,
            plan: billing?.plan ?? 'free',
            status: billing?.status ?? 'none',
            updatedAt: new Date(),
          },
        },
        { upsert: true },
      );
      billing = await db.collection('org_billing').findOne({ orgId: ctx.orgId });
    }

    const url = await createCheckoutSession(fetchFn, config, {
      orgId: ctx.orgId,
      customerId: String(customerId),
    });
    return NextResponse.json({ url });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof StripeConfigurationError) {
      return NextResponse.json({ error: 'Billing is not configured' }, { status: 503 });
    }
    console.error('POST /api/billing/checkout failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Checkout could not be started' }, { status: 500 });
  }
}
