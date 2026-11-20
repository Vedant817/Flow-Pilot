import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { dbConnect } from '@/lib/mongodb';
import { rateLimitAsync } from '@/lib/rate-limit';
import {
  ATTRIBUTIONS,
  fetchPublicReference,
  storePublicReference,
  type ReferenceHttp,
} from '@/lib/reference/public-data';

function denied(error: unknown) {
  if (error instanceof AuthorizationError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  console.error('Reference catalog failed', error instanceof Error ? error.name : 'UnknownError');
  return NextResponse.json({ error: 'Reference catalog is unavailable' }, { status: 500 });
}

export async function GET() {
  try {
    const auth = await requireCapability('tenant.inventory.read');
    let canSync = false;
    try {
      await requireCapability('admin.operate');
      canSync = true;
    } catch (error) {
      if (!(error instanceof AuthorizationError)) throw error;
    }
    const db = (await dbConnect()).connection.db!;
    const [products, prices, rates, mandi] = await Promise.all([
      db.collection('reference_products').find({ orgId: auth.orgId }).sort({ syncedAt: -1 }).limit(8).toArray(),
      db.collection('reference_prices').find({ orgId: auth.orgId }).sort({ observedOn: -1 }).limit(5).toArray(),
      db.collection('reference_fx').find({ orgId: auth.orgId }).sort({ rateDate: -1 }).limit(1).toArray(),
      db.collection('reference_mandi').find({ orgId: auth.orgId }).sort({ arrivalDate: -1 }).limit(5).toArray(),
    ]);
    return NextResponse.json({
      canSync,
      attributions: ATTRIBUTIONS,
      products,
      prices,
      rate: rates[0] ?? null,
      mandi,
      note: 'Public reference rows are not this workspace inventory, orders, or dealer book.',
    });
  } catch (error) {
    return denied(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireCapability('admin.operate');
    const limited = await rateLimitAsync(req, { windowMs: 60_000, max: 4, keyPrefix: 'reference-sync' });
    if (!limited.ok) {
      return NextResponse.json({ error: 'Rate limit exceeded. Retry shortly.' }, { status: 429 });
    }
    const page = await fetchPublicReference(fetch as unknown as ReferenceHttp, process.env.DATA_GOV_IN_API_KEY);
    const stored = await storePublicReference((await dbConnect()).connection.db!, auth.orgId, page);
    return NextResponse.json({
      stored,
      errors: page.errors,
      mandiSkipped: page.mandiSkipped ?? null,
      attributions: ATTRIBUTIONS,
    });
  } catch (error) {
    return denied(error);
  }
}
