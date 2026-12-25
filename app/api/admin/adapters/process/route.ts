import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { readJsonObject, RequestValidationError } from '@/lib/validation/request';
import {
  AdapterConfigurationError,
  assertSafeAdapterEndpoint,
  drainAdapterJobs,
  HttpAdapterProvider,
  loadAdapterCredential,
  type AdapterCredentialDb,
  type AdapterJobDb,
} from '@/lib/adapters';
import { logError, observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.adapters.process',
    handler: async () => {
      try {
        const auth = await requireCapability('service.adapterSync', request);
        const body = await readJsonObject(request, { maxBytes: 16_384 }).catch(() => ({})) as Record<string, unknown>;
        const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
        if (!providerId) {
          return NextResponse.json({ error: 'providerId is required' }, { status: 400 });
        }
        const limit = typeof body.limit === 'number' && Number.isFinite(body.limit)
          ? Math.floor(body.limit)
          : 25;
        const conn = await dbConnect();
        const db = conn.connection.db!;
        const keys = [
          process.env.INTEGRATION_ENCRYPTION_KEY?.trim() ?? '',
          process.env.INTEGRATION_ENCRYPTION_KEY_PREVIOUS?.trim() ?? '',
        ].filter(Boolean);
        const credential = await loadAdapterCredential(db as unknown as AdapterCredentialDb, {
          orgId: auth.orgId,
          providerId,
          keys,
        });
        if (!credential) {
          // Missing configuration is not success: queued jobs stay queued.
          return NextResponse.json(
            { error: 'Adapter is not configured for this workspace', configured: false },
            { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
          );
        }
        await assertSafeAdapterEndpoint(credential.endpointUrl);
        const provider = new HttpAdapterProvider({
          providerId,
          endpointUrl: credential.endpointUrl,
          apiSecret: credential.apiSecret,
        });
        const result = await drainAdapterJobs(db as unknown as AdapterJobDb, {
          orgId: auth.orgId,
          provider,
          providerId,
          scopes: credential.scopes,
          limit,
        });
        return NextResponse.json(
          { configured: true, ...result },
          { headers: { 'Cache-Control': 'private, no-store' } },
        );
      } catch (error) {
        if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
        if (error instanceof RequestValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
        if (error instanceof AdapterConfigurationError) {
          return NextResponse.json({ error: 'Adapter configuration unavailable', configured: false }, { status: 503 });
        }
        logError('adapter.process.failed', error);
        return NextResponse.json({ error: 'Adapter job processing failed' }, { status: 500 });
      }
    },
  });
}
