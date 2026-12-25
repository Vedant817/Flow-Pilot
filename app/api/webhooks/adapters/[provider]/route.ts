import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import {
  AdapterConfigurationError,
  AdapterValidationError,
  applyReturnDto,
  applyShipmentDto,
  applyStockDto,
  createCanonicalAdapterHandlers,
  findAdapterCredentialRecord,
  loadAdapterCredential,
  parseAdapterDto,
  processAdapterWebhook,
  upsertMapping,
  verifyAdapterWebhook,
  type AdapterCredentialDb,
  type AdapterWebhookDb,
  type ShipmentDto,
  type StockDto,
  type ReturnDto,
} from '@/lib/adapters';
import { logError, logEvent, observeHttpRequest } from '@/lib/observability/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const MAX_BODY_BYTES = 1_000_000;

function envelope(rawBody: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AdapterValidationError('Webhook body must be JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdapterValidationError('Webhook body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function requiredString(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (typeof value !== 'string' || !value.trim()) throw new AdapterValidationError(`${field} is required`);
  return value.trim();
}

async function handleWebhook(request: NextRequest, providerId: string): Promise<NextResponse> {
  await requireCapability('public.adapterWebhook', request);
  const rawBody = Buffer.from(await request.arrayBuffer());
  if (rawBody.length > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'Webhook body too large' }, { status: 413 });
  }
  const body = envelope(rawBody);
  const externalAccountId = requiredString(body, 'externalAccountId');
  const eventId = requiredString(body, 'eventId');
  const eventType = requiredString(body, 'type');
  const externalId = requiredString(body, 'externalId');
  const sequenceRaw = body.sequence;
  const sequence = sequenceRaw === undefined ? undefined : Number(sequenceRaw);
  if (sequence !== undefined && (!Number.isSafeInteger(sequence) || sequence < 0)) {
    throw new AdapterValidationError('sequence must be a non-negative integer');
  }
  const data = (body.data && typeof body.data === 'object' && !Array.isArray(body.data))
    ? body.data as Record<string, unknown>
    : {};

  const conn = await dbConnect();
  const db = conn.connection.db!;
  const keys = [process.env.INTEGRATION_ENCRYPTION_KEY ?? '', process.env.INTEGRATION_ENCRYPTION_KEY_PREVIOUS ?? ''];
  const record = await findAdapterCredentialRecord(db as unknown as AdapterCredentialDb, { providerId, externalAccountId });
  if (!record) {
    return NextResponse.json({ error: 'Adapter not configured for this account' }, { status: 404 });
  }
  const credential = await loadAdapterCredential(db as unknown as AdapterCredentialDb, {
    orgId: record.orgId,
    providerId,
    keys,
  });
  if (!credential) {
    return NextResponse.json({ error: 'Adapter credential unavailable' }, { status: 503 });
  }
  const signatureValid = verifyAdapterWebhook({
    secret: credential.webhookSecret,
    rawBody,
    header: request.headers.get('x-adapter-signature'),
  });
  if (!signatureValid) {
    return NextResponse.json({ error: 'Invalid adapter webhook signature' }, { status: 401 });
  }

  const handlers = createCanonicalAdapterHandlers();
  const orgId = record.orgId;
  const objectTypeByEvent: Record<string, string> = {
    'product.updated': 'product',
    'stock.updated': 'stock',
    'order.updated': 'order',
    'shipment.created': 'shipment',
    'return.requested': 'return',
    'credit_memo.updated': 'credit_memo',
  };
  const objectType = objectTypeByEvent[eventType] ?? 'product';

  const outcome = await processAdapterWebhook({
    db: db as unknown as AdapterWebhookDb,
    orgId,
    providerId,
    event: {
      eventId,
      ...(sequence !== undefined ? { sequence } : {}),
      objectType,
      externalId,
      data,
    },
    apply: async () => {
      const ctx = { providerId, workspaceId: orgId };
      switch (eventType) {
        case 'stock.updated': {
          const dto = parseAdapterDto('stock', data, ctx) as StockDto;
          return applyStockDto(db as unknown as AdapterWebhookDb, handlers, { orgId, providerId, dto, sequence });
        }
        case 'shipment.created': {
          const dto = parseAdapterDto('shipment', data, ctx) as ShipmentDto;
          const rawLines = Array.isArray(data.lines) ? data.lines : [];
          const lines = rawLines.map((line) => {
            const record = line as Record<string, unknown>;
            const quantity = Number(record.quantity);
            if (typeof record.productExternalId !== 'string' || !Number.isSafeInteger(quantity) || quantity <= 0) {
              throw new AdapterValidationError('shipment lines require productExternalId and a positive integer quantity');
            }
            return { productExternalId: record.productExternalId, quantity };
          });
          if (!lines.length) throw new AdapterValidationError('shipment.created requires at least one line');
          return applyShipmentDto(db as unknown as AdapterWebhookDb, handlers, { orgId, providerId, dto, lines });
        }
        case 'return.requested': {
          const dto = parseAdapterDto('return', data, ctx) as ReturnDto;
          return applyReturnDto(db as unknown as AdapterWebhookDb, handlers, { orgId, providerId, dto });
        }
        case 'product.updated':
        case 'order.updated':
        case 'credit_memo.updated': {
          const dto = parseAdapterDto(objectType as 'product' | 'order' | 'credit_memo', data, ctx);
          await upsertMapping(db as unknown as AdapterWebhookDb, {
            orgId,
            providerId,
            objectType,
            externalId: dto.externalId,
          });
          return { recorded: true };
        }
        default: {
          logEvent('warn', 'adapter.webhook.unknown_type', { orgId, provider: providerId, kind: eventType });
          return { ignored: true };
        }
      }
    },
  });

  return NextResponse.json(
    { ok: true, status: outcome.status, ...(outcome.status === 'applied' && outcome.sequence !== undefined ? { sequence: outcome.sequence } : {}) },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  return observeHttpRequest({
    headers: request.headers,
    operation: 'http.webhooks.adapters',
    handler: async () => {
      try {
        return await handleWebhook(request, provider);
      } catch (error) {
        if (error instanceof AuthorizationError) {
          return NextResponse.json({ error: error.message }, { status: error.status });
        }
        if (error instanceof AdapterValidationError) {
          return NextResponse.json({ error: error.message }, { status: 400 });
        }
        if (error instanceof AdapterConfigurationError) {
          return NextResponse.json({ error: 'Adapter credential unavailable' }, { status: 503 });
        }
        logError('adapter.webhook.failed', error, { provider });
        return NextResponse.json({ error: 'Adapter webhook failed' }, { status: 500 });
      }
    },
  });
}
