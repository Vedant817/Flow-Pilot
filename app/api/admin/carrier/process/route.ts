import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'crypto';
import { AuthorizationError, isAdminSecretValid, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { processCarrierJobs, type CarrierJobsDb } from '@/lib/carriers/jobs';
import { resolveCarrierProvider } from '@/lib/carriers/provider';
import { processNotificationJobs, resolveNotificationSender, type NotificationsDb } from '@/lib/notifications/jobs';
import { logError, observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const maxDuration = 300;

async function drainOrg(db: unknown, orgId: string) {
  const labels = await processCarrierJobs(db as CarrierJobsDb, orgId, resolveCarrierProvider(), 25);
  const notifications = await processNotificationJobs(
    db as unknown as NotificationsDb, orgId, resolveNotificationSender(), 25,
  );
  return { orgId, labels, notifications };
}

export async function POST(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.carrier.process',
    handler: () => processCarrierPost(request),
  });
}

async function processCarrierPost(request: NextRequest) {
  try {
    const auth = await requireCapability('service.carrierProcess', request);
    const conn = await dbConnect();
    const result = await drainOrg(conn.connection.db!, auth.orgId);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logError('carrier.process.failed', error);
    return NextResponse.json({ error: 'Carrier job processing failed' }, { status: 500 });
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

/** Cron sweep across every workspace with queued carrier/notification work. */
export async function GET(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.carrier.sweep',
    handler: () => processCarrierGet(request),
  });
}

async function processCarrierGet(request: NextRequest) {
  try {
    if (isCronAuthorized(request)) {
      const conn = await dbConnect();
      const db = conn.connection.db!;
      const [carrierOrgs, notificationOrgs] = await Promise.all([
        db.collection('carrier_jobs').distinct('orgId', { status: { $in: ['queued', 'processing'] } } as never),
        db.collection('notification_jobs').distinct('orgId', { status: { $in: ['pending', 'processing'] } } as never),
      ]);
      const orgIds = [...new Set([...carrierOrgs, ...notificationOrgs].map(String))];
      const results = [];
      for (const orgId of orgIds) results.push(await drainOrg(db, orgId));
      return NextResponse.json({ mode: 'sweep', results });
    }

    const auth = await requireCapability('service.carrierProcess', request);
    const conn = await dbConnect();
    const result = await drainOrg(conn.connection.db!, auth.orgId);
    return NextResponse.json({ mode: 'org', ...result });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logError('carrier.sweep.failed', error);
    return NextResponse.json({ error: 'Carrier cron sweep failed' }, { status: 500 });
  }
}
