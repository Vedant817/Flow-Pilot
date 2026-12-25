import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { readJsonObject, RequestValidationError } from '@/lib/validation/request';
import { reconcileAdapterJobs, requeueAdapterJob, type AdapterJobDb } from '@/lib/adapters';
import { logError, observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.adapters.jobs.list',
    handler: async () => {
      try {
        const auth = await requireCapability('admin.operate', request);
        const conn = await dbConnect();
        const summary = await reconcileAdapterJobs(conn.connection.db! as unknown as AdapterJobDb, auth.orgId);
        return NextResponse.json(summary, { headers: { 'Cache-Control': 'private, no-store' } });
      } catch (error) {
        if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
        logError('adapter.jobs.list.failed', error);
        return NextResponse.json({ error: 'Failed to load adapter jobs' }, { status: 500 });
      }
    },
  });
}

export async function POST(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.adapters.jobs.requeue',
    handler: async () => {
      try {
        const auth = await requireCapability('admin.operate', request);
        const body = await readJsonObject(request, { maxBytes: 16_384 });
        const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
        if (!jobId) return NextResponse.json({ error: 'jobId is required' }, { status: 400 });
        const conn = await dbConnect();
        const requeued = await requeueAdapterJob(conn.connection.db! as unknown as AdapterJobDb, {
          orgId: auth.orgId,
          jobId,
        });
        if (!requeued) {
          return NextResponse.json({ error: 'Dead-letter job not found' }, { status: 404 });
        }
        return NextResponse.json({ requeued: true }, { headers: { 'Cache-Control': 'private, no-store' } });
      } catch (error) {
        if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
        if (error instanceof RequestValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
        logError('adapter.jobs.requeue.failed', error);
        return NextResponse.json({ error: 'Failed to requeue adapter job' }, { status: 500 });
      }
    },
  });
}
