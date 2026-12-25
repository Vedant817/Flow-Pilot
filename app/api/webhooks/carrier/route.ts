import { NextRequest, NextResponse } from 'next/server';
import { createHmac, timingSafeEqual } from 'crypto';
import dbConnect from '@/lib/mongodb';
import { applyTrackingEvent } from '@/lib/carriers/events';
import { isCarrierStatus } from '@/lib/carriers/tracking';

function signatureValid(raw: Buffer, header: string | null, secret: string): boolean {
  if (!header || header.length > 512) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  let provided: Buffer;
  try {
    provided = /^[0-9a-f]{64}$/i.test(header) ? Buffer.from(header, 'hex') : Buffer.from(header, 'base64');
  } catch {
    return false;
  }
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

interface CarrierWebhookBody {
  webhookId?: unknown;
  trackingNumber?: unknown;
  carrierRef?: unknown;
  shipmentId?: unknown;
  status?: unknown;
  at?: unknown;
  note?: unknown;
}

export async function POST(req: NextRequest) {
  const secret = process.env.CARRIER_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return NextResponse.json({ error: 'Carrier webhook is not configured' }, { status: 503 });
  }
  const raw = Buffer.from(await req.arrayBuffer());
  if (raw.length > 1_000_000) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }
  if (!signatureValid(raw, req.headers.get('x-carrier-signature'), secret)) {
    return NextResponse.json({ error: 'Invalid carrier signature' }, { status: 401 });
  }

  let body: CarrierWebhookBody;
  try {
    body = JSON.parse(raw.toString('utf8')) as CarrierWebhookBody;
  } catch {
    return NextResponse.json({ error: 'Invalid webhook payload' }, { status: 400 });
  }

  const webhookId = typeof body.webhookId === 'string' ? body.webhookId.trim() : '';
  const status = body.status;
  if (!webhookId || webhookId.length > 200 || !isCarrierStatus(status)) {
    return NextResponse.json({ error: 'Webhook identity or status is incomplete' }, { status: 400 });
  }

  try {
    const conn = await dbConnect();
    const db = conn.connection.db!;
    const filter: Record<string, unknown> = {};
    if (typeof body.shipmentId === 'string' && body.shipmentId) filter._id = body.shipmentId;
    else if (typeof body.carrierRef === 'string' && body.carrierRef) filter.carrierRef = body.carrierRef;
    else if (typeof body.trackingNumber === 'string' && body.trackingNumber) filter.trackingNumber = body.trackingNumber;
    else return NextResponse.json({ error: 'Shipment reference is required' }, { status: 400 });

    const shipment = await db.collection('shipments').findOne(filter as never);
    if (!shipment) {
      return NextResponse.json({ error: 'Shipment not found' }, { status: 404 });
    }

    const at = typeof body.at === 'string' && !Number.isNaN(Date.parse(body.at))
      ? new Date(body.at)
      : undefined;
    const result = await applyTrackingEvent(db as never, {
      orgId: String((shipment as Record<string, any>).orgId),
      shipmentId: String((shipment as Record<string, any>)._id),
      webhookId,
      status,
      at,
      note: typeof body.note === 'string' ? body.note : undefined,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    console.error('Carrier webhook failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Carrier webhook could not be recorded' }, { status: 500 });
  }
}
