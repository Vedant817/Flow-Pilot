import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { AuthorizationError, isAdminSecretValid, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { drainAllShopifyWorkspaces, drainShopifyJobs } from '@/lib/shopify/jobs';
import { readOptionalJsonObject } from '@/lib/validation/request';
import { enqueueShopifyJob, type ShopifyDb } from '@/lib/shopify/connection';
import type { SyncDb } from '@/lib/shopify/sync';
import { logError, observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.shopify.process',
    handler: () => processShopifyPost(request),
  });
}

async function processShopifyPost(request: NextRequest) {
  try {
    const auth = await requireCapability('service.shopifySync', request);
    const body = await readOptionalJsonObject(request, { maxBytes: 16_384 });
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
    logError('shopify.process.failed', error);
    return NextResponse.json({ error: 'Shopify job processing failed' }, { status: 500 });
  }
}

function bearerEquals(header: string | null, secret: string | undefined): boolean {
  if (!header || !secret) return false;
  const expected = Buffer.from(secret);
  const provided = Buffer.from(header);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

function isCronAuthorized(request: NextRequest): boolean {
  if (isAdminSecretValid(request)) return true;
  const authorization = request.headers.get('authorization') ?? '';
  return authorization.startsWith('Bearer ')
    && bearerEquals(authorization.slice('Bearer '.length), process.env.CRON_SECRET?.trim());
}

/**
 * Periodic reconcile (vercel.json cron). A maintenance-secret caller sweeps
 * every workspace with an active shop; a signed-in workspace admin
 * reconciles only their own workspace. Neither path accepts anonymous calls.
 */
export async function GET(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.shopify.sweep',
    handler: () => processShopifyGet(request),
  });
}

async function processShopifyGet(request: NextRequest) {
  try {
    if (isCronAuthorized(request)) {
      const conn = await dbConnect();
      const db = conn.connection.db! as unknown as SyncDb;
      const results = await drainAllShopifyWorkspaces(db, fetch as never, 10);
      return NextResponse.json({ mode: 'sweep', results });
    }

    const auth = await requireCapability('service.shopifySync', request);
    const conn = await dbConnect();
    const db = conn.connection.db! as unknown as SyncDb;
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
    const result = await drainShopifyJobs(db, auth.orgId, fetch as never, 10);
    return NextResponse.json({ mode: 'org', orgId: auth.orgId, ...result });
  } catch (error: unknown) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logError('shopify.sweep.failed', error);
    return NextResponse.json({ error: 'Shopify reconcile failed' }, { status: 500 });
  }
}
