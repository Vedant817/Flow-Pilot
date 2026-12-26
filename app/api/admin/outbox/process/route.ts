import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { drainOutbox } from '@/lib/orders/outbox';
import { readOptionalJsonObject } from '@/lib/validation/request';
import { logError, observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.outbox.process',
    handler: () => processOutbox(request),
  });
}

async function processOutbox(request: NextRequest) {
  try {
    const auth = await requireCapability('service.outbox', request);
    const body = await readOptionalJsonObject(request, { maxBytes: 16_384 });
    const limit =
      typeof body?.limit === 'number' && Number.isFinite(body.limit)
        ? Math.floor(body.limit)
        : 25;

    await dbConnect();
    const result = await drainOutbox(auth.orgId, limit);
    return NextResponse.json(result);
  } catch (error: unknown) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    }
    logError('outbox.process.failed', error);
    return NextResponse.json(
      { error: 'Outbox processing failed' },
      { status: 500 }
    );
  }
}
