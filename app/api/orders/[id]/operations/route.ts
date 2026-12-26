import mongoose from 'mongoose';
import { NextRequest, NextResponse } from 'next/server';
import { requireWorkspace, requirePermission, AuthorizationError } from '@/lib/auth';
import { hasPermission } from '@/lib/authorization';
import dbConnect from '@/lib/mongodb';
import { Order } from '@/models/Order';
import { Shipment } from '@/models/Shipment';
import { ReturnAuthorization } from '@/models/ReturnAuthorization';
import { StockConflict } from '@/lib/inventory/ledger';
import { resolveIdempotencyKey, IdempotencyError } from '@/lib/orders/idempotency';
import { createShipment, markShipmentDelivered, requestReturn, decideReturn, receiveReturn, allocateOrder, cancelUnfulfilled, rotateTrackingLink, settleCreditMemo } from '@/lib/orders/operations';
import { readJsonObject, RequestValidationError } from '@/lib/validation/request';
import { ObjectId } from 'mongodb';
import { CursorError, cursorFromRow, decodeCursor, filterHash, parseLimit, withKeyset } from '@/lib/pagination/cursor';

function cursorObjectId(id: string) {
  if (!/^[a-fA-F0-9]{24}$/.test(id)) throw new Error('Invalid cursor id');
  return new ObjectId(id);
}

async function pageOperationSection<T extends object>(args: {
  scope: Record<string, unknown>;
  field: string;
  cursorValue: string | null;
  limit: number;
  fetch: (filter: Record<string, unknown>) => PromiseLike<T[]>;
}): Promise<{ rows: T[]; nextCursor: string | null }> {
  const sort = [{ field: args.field, dir: -1 as const, type: 'date' as const }];
  const hash = filterHash({ filter: args.scope, sort });
  const cursor = decodeCursor(args.cursorValue, hash);
  const pageFilter = withKeyset(args.scope, sort, cursor, -1, cursorObjectId);
  const rowsPlus = await args.fetch(pageFilter);
  const rows = rowsPlus.slice(0, args.limit);
  return {
    rows,
    nextCursor: rowsPlus.length > args.limit && rows.length
      ? cursorFromRow(rows[rows.length - 1] as Record<string, unknown>, sort, hash)
      : null,
  };
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await requireWorkspace();
    if (!hasPermission(auth.role, 'orders:write') && !hasPermission(auth.role, 'returns:approve')) throw new AuthorizationError('Operational access required', 403);
    const { id } = await params;
    if (!mongoose.isValidObjectId(id)) throw new StockConflict('Invalid order ID', 400);
    await dbConnect();
    const order = await Order.findOne({ _id: id, orgId: auth.orgId }).select('products pricing status date time').lean();
    if (!order) throw new StockConflict('Order not found', 404);
    const scope = { orgId: auth.orgId, orderId: id };
    const limit = parseLimit(request.nextUrl.searchParams.get('limit'), { default: 100, max: 100 });
    const sp = request.nextUrl.searchParams;
    const [shipmentsPage, returnsPage, creditsPage, shortagesPage] = await Promise.all([
      pageOperationSection({
        scope, field: 'shippedAt', cursorValue: sp.get('shipmentsCursor'), limit,
        fetch: (filter) => Shipment.find(filter).sort({ shippedAt: -1, _id: -1 }).limit(limit + 1).lean(),
      }),
      pageOperationSection({
        scope, field: 'requestedAt', cursorValue: sp.get('returnsCursor'), limit,
        fetch: (filter) => ReturnAuthorization.find(filter).sort({ requestedAt: -1, _id: -1 }).limit(limit + 1).lean(),
      }),
      pageOperationSection({
        scope, field: 'createdAt', cursorValue: sp.get('creditsCursor'), limit,
        fetch: (filter) => mongoose.connection.db!.collection('financial_credits').find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).toArray(),
      }),
      pageOperationSection({
        scope, field: 'updatedAt', cursorValue: sp.get('shortagesCursor'), limit,
        fetch: (filter) => mongoose.connection.db!.collection('allocation_shortages').find(filter).sort({ updatedAt: -1, _id: -1 }).limit(limit + 1).toArray(),
      }),
    ]);
    return NextResponse.json({ order, shipments: shipmentsPage.rows, returns: returnsPage.rows, credits: creditsPage.rows, shortages: shortagesPage.rows, nextCursors: {
      shipments: shipmentsPage.nextCursor,
      returns: returnsPage.nextCursor,
      credits: creditsPage.nextCursor,
      shortages: shortagesPage.nextCursor,
    }, capabilities: {
      dispatch: hasPermission(auth.role, 'inventory:write') && hasPermission(auth.role, 'orders:write'),
      allocate: hasPermission(auth.role, 'inventory:write') && hasPermission(auth.role, 'orders:write'),
      cancelUnfulfilled: hasPermission(auth.role, 'inventory:write') && hasPermission(auth.role, 'orders:write'),
      requestReturn: hasPermission(auth.role, 'orders:write'), approveReturn: hasPermission(auth.role, 'returns:approve'),
    } }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return failure(error); }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    if (!request.headers.get('content-type')?.startsWith('application/json')) throw new StockConflict('JSON content type required', 415);
    if (request.headers.get('origin') && request.headers.get('origin') !== request.nextUrl.origin) throw new AuthorizationError('Cross-origin mutation refused', 403);
    const auth = await requireWorkspace();
    const { id } = await params;
    const body = await readJsonObject(request, { maxBytes: 65_536 });
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StockConflict('Invalid operation payload', 400);
    const actor = { orgId: auth.orgId, userId: auth.userId, role: auth.role };
    const key = () => resolveIdempotencyKey(request.headers.get('idempotency-key'), body.idempotencyKey);
    let result: unknown;
    switch (body.action) {
      case 'shipment.create':
        await requirePermission('orders:write'); await requirePermission('inventory:write');
        result = await createShipment(actor, id, { lines: body.lines, carrier: body.carrier, trackingNumber: body.trackingNumber, key: key(), dropoff: body.dropoff, parcel: body.parcel, carrierRef: body.carrierRef }); break;
      case 'shipment.rotate_tracking_link':
        await requirePermission('orders:write');
        result = await rotateTrackingLink(actor, id, { key: key() }); break;
      case 'shipment.deliver':
        await requirePermission('orders:write');
        result = await markShipmentDelivered(actor, id, body.shipmentId, body.note); break;
      case 'return.request':
        await requirePermission('orders:write');
        result = await requestReturn(actor, id, { lines: body.lines, reason: body.note, key: key() }); break;
      case 'return.authorize': case 'return.reject':
        await requirePermission('returns:approve');
        result = await decideReturn(actor, id, body.returnId, body.action === 'return.authorize', body.note); break;
      case 'return.receive':
        await requirePermission('orders:write'); await requirePermission('inventory:write');
        result = await receiveReturn(actor, id, body.returnId, { lines: body.lines, note: body.note, key: key(), restockingFeeBps: body.restockingFeeBps, taxBps: body.taxBps }); break;
      case 'credit.settle':
        await requirePermission('returns:approve');
        result = await settleCreditMemo(actor, id, { creditId: body.creditId, creditRequestKey: body.creditRequestKey, key: key(), reference: body.reference }); break;
      case 'order.allocate':
        await requirePermission('orders:write'); await requirePermission('inventory:write');
        result = await allocateOrder(actor, id, { reason: body.note, key: key() }); break;
      case 'order.cancel_unfulfilled':
        await requirePermission('orders:write'); await requirePermission('inventory:write');
        result = await cancelUnfulfilled(actor, id, { lines: body.lines, reason: body.note, key: key() }); break;
      default: throw new StockConflict('Unknown order operation', 400);
    }
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return failure(error); }
}
function failure(error: unknown) {
  if (error instanceof CursorError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof AuthorizationError || error instanceof StockConflict || error instanceof IdempotencyError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof RequestValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
  if (error instanceof SyntaxError) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  console.error('Order operation failed', error instanceof Error ? error.name : 'UnknownError');
  return NextResponse.json({ error: 'Operation unavailable; retry with the same idempotency key' }, { status: 503 });
}
