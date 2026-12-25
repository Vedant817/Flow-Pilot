import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { readJsonObject, RequestValidationError } from '@/lib/validation/request';
import {
  AdapterConfigurationError,
  assertSafeAdapterEndpoint,
  listAdapterCredentials,
  rotateAdapterCredentialSecrets,
  saveAdapterCredential,
  type AdapterCredentialDb,
} from '@/lib/adapters';
import { logError, observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function metadata(record: Awaited<ReturnType<typeof listAdapterCredentials>>[number]) {
  return {
    providerId: record.providerId,
    externalAccountId: record.externalAccountId,
    endpointUrl: record.endpointUrl,
    scopes: record.scopes,
    keyFingerprint: record.keyFingerprint,
    connectedBy: record.connectedBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.rotatedAt ? { rotatedAt: record.rotatedAt } : {}),
  };
}

export async function GET(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.adapters.list',
    handler: async () => {
      try {
        const auth = await requireCapability('admin.operate', request);
        const conn = await dbConnect();
        const credentials = await listAdapterCredentials(conn.connection.db! as unknown as AdapterCredentialDb, auth.orgId);
        return NextResponse.json(
          { credentials: credentials.map(metadata) },
          { headers: { 'Cache-Control': 'private, no-store' } },
        );
      } catch (error) {
        if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
        logError('adapter.credentials.list.failed', error);
        return NextResponse.json({ error: 'Failed to list adapter credentials' }, { status: 500 });
      }
    },
  });
}

export async function POST(request: NextRequest) {
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.admin.adapters.configure',
    handler: async () => {
      try {
        const auth = await requireCapability('admin.operate', request);
        const body = await readJsonObject(request, { maxBytes: 32_768 });
        const conn = await dbConnect();
        const db = conn.connection.db! as unknown as AdapterCredentialDb;
        const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
        if (!providerId || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(providerId)) {
          return NextResponse.json({ error: 'providerId is required' }, { status: 400 });
        }

        if (body.action === 'rotate') {
          const currentKey = process.env.INTEGRATION_ENCRYPTION_KEY?.trim() ?? '';
          const previousKey = process.env.INTEGRATION_ENCRYPTION_KEY_PREVIOUS?.trim() ?? '';
          const rotated = await rotateAdapterCredentialSecrets(db, {
            orgId: auth.orgId,
            providerId,
            keys: [previousKey, currentKey].filter(Boolean),
            newKey: currentKey,
          });
          return NextResponse.json(
            { credential: metadata(rotated) },
            { headers: { 'Cache-Control': 'private, no-store' } },
          );
        }

        const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
        const externalAccountId = typeof body.externalAccountId === 'string' ? body.externalAccountId.trim() : '';
        const apiSecret = typeof body.apiSecret === 'string' ? body.apiSecret : '';
        const webhookSecret = typeof body.webhookSecret === 'string' ? body.webhookSecret : '';
        if (!endpointUrl || !externalAccountId || !apiSecret || !webhookSecret) {
          return NextResponse.json(
            { error: 'externalAccountId, endpointUrl, apiSecret and webhookSecret are required' },
            { status: 400 },
          );
        }
        await assertSafeAdapterEndpoint(endpointUrl);
        const record = await saveAdapterCredential(db, {
          orgId: auth.orgId,
          providerId,
          externalAccountId,
          endpointUrl,
          scopes: body.scopes,
          apiSecret,
          webhookSecret,
          connectedBy: auth.userId,
          key: process.env.INTEGRATION_ENCRYPTION_KEY?.trim() ?? '',
        });
        return NextResponse.json(
          { credential: metadata(record) },
          { headers: { 'Cache-Control': 'private, no-store' } },
        );
      } catch (error) {
        if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
        if (error instanceof RequestValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
        if (error instanceof AdapterConfigurationError) return NextResponse.json({ error: error.message }, { status: 503 });
        logError('adapter.credentials.configure.failed', error);
        return NextResponse.json({ error: 'Failed to configure adapter credential' }, { status: 500 });
      }
    },
  });
}
