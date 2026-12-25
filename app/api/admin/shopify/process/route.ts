import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { drainShopifyJobs } from '@/lib/shopify/jobs';
import { enqueueShopifyJob, type ShopifyDb } from '@/lib/shopify/connection';
import type { SyncDb } from '@/lib/shopify/sync';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  try {
    const auth = await requireCapability('service.shopifySync', request);
    const body = await request.json().catch(() => ({}));
    const limit =
      typeof body?.limit === 'number' && Number.isFinite(body.limit)
        ? Math.floor(body.limit)
        : 10;

    const conn = await dbConnect();
    const db = conn.connection.db! as unknown as SyncDb;
    if (body?.reconcile === true) {
      const active = await db.collection('shop_connections').findOne({
        orgId: auth.orgId,
        status: 'active',
      });
      if (active?.shopDomain) {
        await enqueueShopifyJob(db as unknown as ShopifyDb, {
          orgId: auth.orgId,
          shopDomain: String(active.shopDomain),
          type: 'shopify/bootstrap-sync',
        });
      }
    }
    const result = await drainShopifyJobs(db, auth.orgId, fetch as never, limit);
    return NextResponse.json(result);
  } catch (error: unknown) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Shopify job processing failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Shopify job processing failed' }, { status: 500 });
  }
}

/** Cron-friendly reconcile trigger (same maintenance auth as POST). */
export async function GET(request: NextRequest) {
  return POST(request);
}
