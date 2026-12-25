import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import {
  StripeConfigurationError,
  createPortalSession,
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
    const billing = await conn.connection.db!
      .collection('org_billing')
      .findOne({ orgId: ctx.orgId });
    const customerId = billing?.stripeCustomerId as string | undefined;
    if (!customerId) {
      return NextResponse.json({ error: 'No Stripe customer yet — start checkout first' }, { status: 409 });
    }

    const url = await createPortalSession(fetch as unknown as StripeFetch, config, customerId);
    return NextResponse.json({ url });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof StripeConfigurationError) {
      return NextResponse.json({ error: 'Billing is not configured' }, { status: 503 });
    }
    console.error('POST /api/billing/portal failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Billing portal could not be opened' }, { status: 500 });
  }
}
