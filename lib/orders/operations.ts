import mongoose, { type ClientSession } from 'mongoose';
import { createHash } from 'crypto';
import dbConnect from '@/lib/mongodb';
import { Order } from '@/models/Order';
import { OrderEvent } from '@/models/OrderEvent';
import { Shipment } from '@/models/Shipment';
import { ReturnAuthorization } from '@/models/ReturnAuthorization';
import { executeStockCommand } from '@/lib/inventory/commands';
import { StockConflict } from '@/lib/inventory/ledger';
import { fulfillmentStatus, planAllocation } from './fulfillment';
import { Inventory } from '@/models/Inventory';
import { creditForReturnedUnits } from './credits';
import { allowedOrderTransitions } from './lifecycle';
import { validateDropoffAddress, validateParcel, type DropoffAddress, type ParcelMetadata } from '@/lib/carriers/address';
import { enqueueLabelJob } from '@/lib/carriers/jobs';
import { enqueueNotification } from '@/lib/notifications/jobs';
import { createTrackingCredential } from '@/lib/order-tracking';
import { resolveSettlementAdapter, type SettlementAdapter } from './settlement';
import { hasPermission, type AppRole, type Permission } from '@/lib/authorization';

export type OperationActor = Readonly<{ orgId: string; userId: string; role: AppRole }>;
export type OperationLine = { productId: string; quantity: number };
type Allocation = { orgId: string; orderId: string; productId: string; reservedUnits: number; fulfilledUnits: number; returnedUnits: number };
type CreditMemo = {
  orgId: string; orderId: string; returnId: string; requestKey: string; requestHash: string;
  amountMinor: number; currency: string; kind: 'credit_memo'; createdAt: Date; actorId: string;
  lines: Array<OperationLine & { disposition: 'restock' | 'damaged' }>;
  grossMinor?: number;
  restockingFeeMinor?: number;
  taxMinor?: number;
  settlement?: {
    status: 'pending' | 'confirmed' | 'failed';
    attempts: number;
    reference?: string;
    provider?: string;
    lastError?: string;
    requestKeys?: string[];
    updatedAt: Date;
  };
};

export function validateOperationLines(lines: unknown): asserts lines is OperationLine[] {
  if (!Array.isArray(lines) || !lines.length || lines.length > 50 ||
    lines.some(line => !line || typeof line.productId !== 'string' || !mongoose.isValidObjectId(line.productId) ||
      !Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > 100_000) ||
    new Set(lines.map(line => line.productId)).size !== lines.length) {
    throw new StockConflict('Use 1-50 unique canonical product lines with positive whole quantities', 400);
  }
}
function requiredText(value: unknown, name: string, limit = 500): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new StockConflict(`Invalid ${name}`, 400);
}
function requireKey(key: string) {
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw new StockConflict('Invalid operation idempotency key', 400);
}
function capability(actor: OperationActor, ...permissions: Permission[]) {
  if (!actor.orgId || !actor.userId || permissions.some(permission => !hasPermission(actor.role, permission))) {
    throw new StockConflict('Operational capability is not authorized', 403);
  }
}
function hash(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function stockKey(kind: string, key: string, productId: string) { return `${kind}:${hash(key).slice(0, 32)}:${productId}`; }
async function transaction<T>(apply: (session: ClientSession) => Promise<T>): Promise<T> {
  await dbConnect();
  const session = await mongoose.startSession();
  const result: { value?: T } = {};
  try { await session.withTransaction(async () => { result.value = await apply(session); }); }
  finally { await session.endSession(); }
  if (result.value === undefined) throw new Error('Operation did not commit');
  return result.value;
}
async function lockOrder(actor: OperationActor, orderId: string, session: ClientSession) {
  if (!mongoose.isValidObjectId(orderId)) throw new StockConflict('Invalid order ID', 400);
  const order = await Order.findOne({ _id: orderId, orgId: actor.orgId }).session(session);
  if (!order) throw new StockConflict('Order not found', 404);
  const locked = await Order.updateOne({ _id: order._id, orgId: actor.orgId, __v: order.get('__v') },
    { $inc: { __v: 1 } }, { session });
  if (locked.modifiedCount !== 1) throw new StockConflict('Order changed; reload before retrying');
  return order;
}
async function timeline(actor: OperationActor, orderId: string, type: 'shipment.created' | 'shipment.delivered' | 'return.requested' | 'return.authorized' | 'return.rejected' | 'return.received' | 'allocation.completed' | 'order.partially_cancelled' | 'tracking_link.rotated', reason: string, session: ClientSession) {
  const order = await Order.findOne({ _id: orderId, orgId: actor.orgId }).session(session);
  if (!order) throw new StockConflict('Order not found', 404);
  await OrderEvent.create([{ orgId: actor.orgId, orderId, actorId: actor.userId, type, toStatus: order.status, reason: reason.slice(0, 500) }], { session });
}

export async function createShipment(actor: OperationActor, orderId: string, input: {
  lines: OperationLine[]; carrier: string; trackingNumber: string; key: string;
  dropoff?: unknown; parcel?: unknown; carrierRef?: string;
}) {
  capability(actor, 'orders:write', 'inventory:write');
  validateOperationLines(input.lines); requiredText(input.carrier, 'carrier', 80);
  requiredText(input.trackingNumber, 'tracking reference', 160); requireKey(input.key);
  const dropoff = input.dropoff === undefined ? undefined : validateDropoffAddress(input.dropoff);
  const parcel = validateParcel(input.parcel);
  if (input.carrierRef != null && (typeof input.carrierRef !== 'string' || input.carrierRef.length > 120)) {
    throw new StockConflict('Invalid carrier reference', 400);
  }
  const requestHash = hash({
    orderId, lines: input.lines, carrier: input.carrier.trim(), trackingNumber: input.trackingNumber.trim(),
    dropoff, parcel, carrierRef: input.carrierRef,
  });
  return transaction(async session => {
    const existing = await Shipment.findOne({ orgId: actor.orgId, requestKey: input.key }).session(session);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new StockConflict('Shipment key has a different intent');
      return { shipment: existing.toObject(), dedup: true };
    }
    const order = await lockOrder(actor, orderId, session);
    for (const line of input.lines) await executeStockCommand({
      orgId: actor.orgId, actorId: actor.userId, orderId, productId: line.productId,
      kind: 'fulfill', units: line.quantity, reason: `Dispatch via ${input.carrier.trim()}`,
      eventKey: stockKey('ship', input.key, line.productId),
    }, session);
    const [shipment] = await Shipment.create([{
      orgId: actor.orgId, orderId, requestKey: input.key, requestHash,
      lines: input.lines, carrier: input.carrier.trim(), trackingNumber: input.trackingNumber.trim(),
      status: 'shipped', shippedAt: new Date(), createdBy: actor.userId,
      ...(dropoff ? { dropoff } : {}),
      ...(Object.keys(parcel).length ? { parcel } : {}),
      ...(input.carrierRef ? { carrierRef: input.carrierRef } : {}),
    }], { session });
    // Label creation and customer notification are durable jobs processed
    // outside this transaction; both carry idempotency keys.
    await enqueueLabelJob(mongoose.connection.db! as never, {
      orgId: actor.orgId,
      shipmentId: String(shipment._id),
      requestKey: stockKey('label', input.key, 'label'),
      session,
    });
    await enqueueNotification(mongoose.connection.db! as never, {
      orgId: actor.orgId,
      orderId,
      recipient: String((order as Record<string, any>).email ?? ''),
      template: 'order_shipped',
      shipmentId: String(shipment._id),
      trackingNumber: input.trackingNumber.trim(),
      optedOut: (order as Record<string, any>).emailNotificationOptOut === true,
      session,
    });
    await timeline(actor, orderId, 'shipment.created', `Shipment ${shipment._id}`, session);
    return { shipment: shipment.toObject(), dedup: false };
  });
}

export async function markShipmentDelivered(actor: OperationActor, orderId: string, shipmentId: string, proof: string) {
  capability(actor, 'orders:write');
  requiredText(proof, 'delivery proof'); if (!mongoose.isValidObjectId(shipmentId)) throw new StockConflict('Invalid shipment ID', 400);
  return transaction(async session => {
    const existing = await Shipment.findOne({ _id: shipmentId, orgId: actor.orgId, orderId }).session(session);
    if (existing?.status === 'delivered') {
      if (existing.deliveryProof !== proof.trim()) throw new StockConflict('Delivery has different recorded proof');
      return { shipment: existing.toObject(), dedup: true };
    }
    const updated = await Shipment.findOneAndUpdate(
      { _id: shipmentId, orgId: actor.orgId, orderId, status: { $in: ['label_created', 'shipped', 'out_for_delivery', 'attempted', 'exception'] } },
      { $set: { status: 'delivered', deliveredAt: new Date(), deliveryProof: proof.trim() } }, { session, new: true });
    if (!updated) throw new StockConflict('Shipment not found or already delivered');
    const deliveredOrder = await Order.findOne({ _id: orderId, orgId: actor.orgId }).session(session);
    await enqueueNotification(mongoose.connection.db! as never, {
      orgId: actor.orgId,
      orderId,
      recipient: String((deliveredOrder as Record<string, any> | null)?.email ?? ''),
      template: 'order_delivered',
      shipmentId: String(shipmentId),
      trackingNumber: String((updated as Record<string, any>).trackingNumber ?? ''),
      optedOut: (deliveredOrder as Record<string, any> | null)?.emailNotificationOptOut === true,
      session,
    });
    await timeline(actor, orderId, 'shipment.delivered', proof.trim(), session);
    return { shipment: updated.toObject() };
  });
}

export async function requestReturn(actor: OperationActor, orderId: string, input: { lines: OperationLine[]; reason: string; key: string }) {
  capability(actor, 'orders:write');
  validateOperationLines(input.lines); requiredText(input.reason, 'return reason'); requireKey(input.key);
  const requestHash = hash({ orderId, lines: input.lines, reason: input.reason.trim() });
  return transaction(async session => {
    const existing = await ReturnAuthorization.findOne({ orgId: actor.orgId, requestKey: input.key }).session(session);
    if (existing) {
      if (existing.requestHash !== requestHash) throw new StockConflict('Return key has a different intent');
      return { authorization: existing.toObject(), dedup: true };
    }
    await lockOrder(actor, orderId, session);
    const allocations = mongoose.connection.db!.collection<Allocation>('inventory_reservations');
    for (const line of input.lines) {
      const allocation = await allocations.findOne({ orgId: actor.orgId, orderId, productId: line.productId }, { session });
      if (!allocation || allocation.fulfilledUnits - allocation.returnedUnits < line.quantity) throw new StockConflict('Return request exceeds fulfilled units');
    }
    const [authorization] = await ReturnAuthorization.create([{
      orgId: actor.orgId, orderId, requestKey: input.key, requestHash, status: 'requested',
      lines: input.lines.map(line => ({ ...line, received: 0 })), reason: input.reason.trim(),
      requestedBy: actor.userId, requestedAt: new Date(),
    }], { session });
    await timeline(actor, orderId, 'return.requested', input.reason.trim(), session);
    return { authorization: authorization.toObject(), dedup: false };
  });
}

export async function decideReturn(actor: OperationActor, orderId: string, returnId: string, authorize: boolean, note: string) {
  capability(actor, 'returns:approve');
  requiredText(note, 'decision note'); if (!mongoose.isValidObjectId(returnId)) throw new StockConflict('Invalid return ID', 400);
  return transaction(async session => {
    const authorization = await ReturnAuthorization.findOne({ _id: returnId, orgId: actor.orgId, orderId }).session(session);
    if (!authorization) throw new StockConflict('Return not found', 404);
    if (authorization.status !== 'requested') {
      if (authorization.decidedBy === actor.userId && authorization.decisionNote === note.trim() &&
        (authorize ? ['authorized', 'received'].includes(authorization.status) : authorization.status === 'rejected')) {
        return { authorization: authorization.toObject(), dedup: true };
      }
      throw new StockConflict('Return is not awaiting authorization');
    }
    if (authorization.requestedBy === actor.userId) throw new StockConflict('A different approver must decide this return', 403);
    await lockOrder(actor, orderId, session);
    if (authorize) {
      const outstanding = await ReturnAuthorization.find({ orgId: actor.orgId, orderId, status: 'authorized' }).session(session).lean();
      for (const line of authorization.lines) {
        const allocation = await mongoose.connection.db!.collection<Allocation>('inventory_reservations')
          .findOne({ orgId: actor.orgId, orderId, productId: line.productId }, { session });
        const held = outstanding.reduce((sum, row) => sum + row.lines.filter(value => value.productId === line.productId)
          .reduce((count, value) => count + value.quantity - value.received, 0), 0);
        if (!allocation || allocation.fulfilledUnits - allocation.returnedUnits - held < line.quantity) {
          throw new StockConflict('Other authorized returns already hold these units');
        }
      }
    }
    authorization.status = authorize ? 'authorized' : 'rejected';
    authorization.decidedBy = actor.userId; authorization.decidedAt = new Date(); authorization.decisionNote = note.trim();
    await authorization.save({ session });
    await timeline(actor, orderId, authorize ? 'return.authorized' : 'return.rejected', note.trim(), session);
    return { authorization: authorization.toObject() };
  });
}

export async function receiveReturn(actor: OperationActor, orderId: string, returnId: string, input: {
  lines: Array<OperationLine & { disposition: 'restock' | 'damaged' }>; note: string; key: string;
  restockingFeeBps?: number; taxBps?: number;
}) {
  capability(actor, 'orders:write', 'inventory:write');
  validateOperationLines(input.lines); requiredText(input.note, 'inspection note'); requireKey(input.key);
  const feeBps = input.restockingFeeBps ?? 0;
  const taxBps = input.taxBps ?? 0;
  if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 5000 ||
    !Number.isSafeInteger(taxBps) || taxBps < 0 || taxBps > 2800) {
    throw new StockConflict('Restocking fee must be 0-5000 bps and tax 0-2800 bps', 400);
  }
  if (!mongoose.isValidObjectId(returnId) || input.lines.some(line => !['restock', 'damaged'].includes(line.disposition))) throw new StockConflict('Invalid return receipt', 400);
  const requestHash = hash({ orderId, returnId, lines: input.lines, note: input.note.trim(), feeBps, taxBps });
  return transaction(async session => {
    const credits = mongoose.connection.db!.collection<CreditMemo>('financial_credits');
    const existing = await credits.findOne({ orgId: actor.orgId, requestKey: input.key }, { session });
    if (existing) {
      if (existing.requestHash !== requestHash) throw new StockConflict('Receipt key has a different intent');
      return { credit: existing, dedup: true };
    }
    const authorization = await ReturnAuthorization.findOne({ _id: returnId, orgId: actor.orgId, orderId, status: 'authorized' }).session(session);
    if (!authorization) throw new StockConflict('Return must be authorized before goods are received');
    const order = await lockOrder(actor, orderId, session);
    if (!order.pricing || order.pricing.currency !== 'INR' || order.pricing.priceSource === 'estimated') throw new StockConflict('Verified price snapshots are required for credits');
    let grossMinor = 0;
    for (const line of input.lines) {
      const approved = authorization.lines.find(row => row.productId === line.productId);
      if (!approved || approved.quantity - approved.received < line.quantity) throw new StockConflict('Receipt exceeds authorized units');
      const allocation = await mongoose.connection.db!.collection<Allocation>('inventory_reservations')
        .findOne({ orgId: actor.orgId, orderId, productId: line.productId }, { session });
      if (!allocation) throw new StockConflict('Fulfillment proof is missing');
      grossMinor += creditForReturnedUnits(order.products, order.pricing.finalMinor, line.productId, allocation.returnedUnits, line.quantity);
      await executeStockCommand({
        orgId: actor.orgId, actorId: actor.userId, orderId, productId: line.productId,
        kind: line.disposition === 'restock' ? 'return' : 'return_damaged', units: line.quantity,
        reason: input.note.trim(), eventKey: stockKey('return', input.key, line.productId),
      }, session);
      approved.received += line.quantity;
    }
    if (authorization.lines.every(line => line.received === line.quantity)) {
      authorization.status = 'received'; authorization.receivedAt = new Date();
    }
    await authorization.save({ session });
    const restockingFeeMinor = Math.floor((grossMinor * feeBps) / 10_000);
    const taxMinor = Math.round(((grossMinor - restockingFeeMinor) * taxBps) / 10_000);
    const amountMinor = grossMinor - restockingFeeMinor + taxMinor;
    const priorCredits = await credits.find({ orgId: actor.orgId, orderId }, { session }).toArray();
    const priorTotal = priorCredits.reduce((sum, c) => sum + Number(c.amountMinor ?? 0), 0);
    if (priorTotal + amountMinor > order.pricing.finalMinor) {
      throw new StockConflict('Cumulative credits would exceed the discounted booked value');
    }
    const credit: CreditMemo = {
      orgId: actor.orgId, orderId, returnId, requestKey: input.key, requestHash,
      amountMinor, grossMinor, restockingFeeMinor, taxMinor,
      currency: order.pricing.currency, kind: 'credit_memo', createdAt: new Date(), actorId: actor.userId, lines: input.lines,
      settlement: { status: 'pending', attempts: 0, requestKeys: [], updatedAt: new Date() },
    };
    await credits.insertOne(credit, { session });
    await timeline(actor, orderId, 'return.received', `Credit memo ${amountMinor} minor units; ${input.note.trim()}`, session);
    return { credit, dedup: false };
  });
}

export interface AllocationLineResult {
  productId: string | null;
  allocated: number;
  shortage: number;
  reason?: string;
}

async function loadAllocations(actor: OperationActor, orderId: string, session: ClientSession) {
  return mongoose.connection.db!.collection<Allocation & { canceledUnits?: number }>('inventory_reservations')
    .find({ orgId: actor.orgId, orderId }, { session }).toArray();
}

/**
 * Automatic allocation: reserve available stock for every canonical line in
 * order sequence and record a durable shortage/backorder for the remainder.
 * Unmapped lines are shorted with an explicit reason instead of blocking the
 * mapped lines. Idempotent per request key.
 */
export async function allocateOrder(actor: OperationActor, orderId: string, input: { key: string; reason: string }) {
  capability(actor, 'orders:write', 'inventory:write');
  requiredText(input.reason, 'allocation reason'); requireKey(input.key);
  const requestHash = hash({ orderId, reason: input.reason.trim() });
  return transaction(async session => {
    const db = mongoose.connection.db!;
    const requests = db.collection('allocation_requests');
    const existing = await requests.findOne({ orgId: actor.orgId, requestKey: input.key }, { session });
    if (existing) {
      if (existing.requestHash !== requestHash) throw new StockConflict('Allocation key has a different intent');
      return { ...(existing.summary as object), dedup: true };
    }
    const order = await lockOrder(actor, orderId, session);
    if (!['pending fulfillment', 'partially fulfilled'].includes(order.status)) {
      throw new StockConflict('This order cannot receive allocations in its current state');
    }
    const allocations = await loadAllocations(actor, orderId, session);
    const byProduct = new Map(allocations.map(row => [row.productId, row]));
    const shortages = db.collection('allocation_shortages');
    const lines: AllocationLineResult[] = [];

    const grouped = new Map<string, number>();
    let unmappedUnits = 0;
    for (const line of order.products) {
      if (!line.productId) { unmappedUnits += line.quantity; continue; }
      grouped.set(line.productId, (grouped.get(line.productId) ?? 0) + line.quantity);
    }

    for (const [productId, ordered] of grouped) {
      const stock = await Inventory.findOne({ _id: productId, orgId: actor.orgId }).session(session);
      const allocation = byProduct.get(productId);
      const available = stock
        ? Math.max(0, stock.quantity - (stock.reservedQuantity ?? 0) - (stock.quarantinedQuantity ?? 0))
        : 0;
      const plan = planAllocation({
        ordered,
        reserved: allocation?.reservedUnits ?? 0,
        fulfilled: allocation?.fulfilledUnits ?? 0,
        canceled: allocation?.canceledUnits ?? 0,
        available,
      });
      let allocated = 0;
      if (plan.allocate > 0 && stock) {
        await executeStockCommand({
          orgId: actor.orgId, actorId: actor.userId, orderId, productId,
          kind: 'reserve', units: plan.allocate, reason: input.reason.trim(),
          eventKey: stockKey('alloc', input.key, productId),
        }, session);
        allocated = plan.allocate;
      }
      if (plan.shortage > 0) {
        await shortages.updateOne(
          { orgId: actor.orgId, orderId, productId, requestKey: input.key },
          {
            $set: {
              orgId: actor.orgId, orderId, productId, requestKey: input.key,
              shortUnits: plan.shortage, reason: stock ? 'insufficient_available_stock' : 'catalog_item_missing',
              updatedAt: new Date(),
            },
            $setOnInsert: { createdAt: new Date() },
          },
          { upsert: true, session },
        );
      }
      lines.push({ productId, allocated, shortage: plan.shortage });
    }
    if (unmappedUnits > 0) {
      await shortages.updateOne(
        { orgId: actor.orgId, orderId, productId: null, requestKey: input.key },
        {
          $set: {
            orgId: actor.orgId, orderId, productId: null, requestKey: input.key,
            shortUnits: unmappedUnits, reason: 'unmapped_product', updatedAt: new Date(),
          },
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true, session },
      );
      lines.push({ productId: null, allocated: 0, shortage: unmappedUnits, reason: 'unmapped_product' });
    }

    const summary = { orderId, lines, dedup: false };
    await requests.insertOne({
      orgId: actor.orgId, requestKey: input.key, requestHash, summary, createdAt: new Date(),
    } as never, { session });
    await timeline(actor, orderId, 'allocation.completed', input.reason.trim(), session);
    return summary;
  });
}

/**
 * Partial cancellation of unfulfilled quantities. Releases reservations for
 * the canceled units, records them as canceled on the reservation (shipped
 * units are never touched), and re-derives the order status from the
 * remaining obligation. Coupon benefit reversal is NOT performed here; a
 * warning is returned when a coupon was applied.
 */
export async function cancelUnfulfilled(actor: OperationActor, orderId: string, input: {
  lines?: OperationLine[]; reason: string; key: string;
}) {
  capability(actor, 'orders:write', 'inventory:write');
  requiredText(input.reason, 'cancellation reason'); requireKey(input.key);
  if (input.lines) validateOperationLines(input.lines);
  const requestHash = hash({ orderId, lines: input.lines ?? 'ALL', reason: input.reason.trim() });
  return transaction(async session => {
    const db = mongoose.connection.db!;
    const requests = db.collection('partial_cancellations');
    const existing = await requests.findOne({ orgId: actor.orgId, requestKey: input.key }, { session });
    if (existing) {
      if (existing.requestHash !== requestHash) throw new StockConflict('Cancellation key has a different intent');
      return { ...(existing.summary as object), dedup: true };
    }
    if (!mongoose.isValidObjectId(orderId)) throw new StockConflict('Invalid order ID', 400);
    const order = await lockOrder(actor, orderId, session);
    if (order.status === 'canceled') throw new StockConflict('Order is already canceled');

    const reservations = db.collection<Allocation & { canceledUnits?: number }>('inventory_reservations');
    const allocations = await loadAllocations(actor, orderId, session);
    const byProduct = new Map(allocations.map(row => [row.productId, row]));
    const orderedByProduct = new Map<string, number>();
    for (const line of order.products) {
      if (!line.productId) throw new StockConflict('Canonical catalog mapping is required before cancellation');
      orderedByProduct.set(line.productId, (orderedByProduct.get(line.productId) ?? 0) + line.quantity);
    }

    const targets = input.lines
      ? input.lines.map(line => [line.productId, line.quantity] as const)
      : [...orderedByProduct.entries()].map(([productId, ordered]) => {
          const a = byProduct.get(productId);
          return [productId, Math.max(0, ordered - (a?.canceledUnits ?? 0) - (a?.fulfilledUnits ?? 0))] as const;
        }).filter(([, qty]) => qty > 0);

    const canceled: Array<{ productId: string; canceled: number; released: number }> = [];
    for (const [productId, requested] of targets) {
      const allocation = byProduct.get(productId);
      const ordered = orderedByProduct.get(productId) ?? 0;
      const cancellable = Math.max(0, ordered - (allocation?.canceledUnits ?? 0) - (allocation?.fulfilledUnits ?? 0));
      const units = Math.min(requested, cancellable);
      if (units <= 0) continue;
      const releasable = Math.min(allocation?.reservedUnits ?? 0, units);
      if (releasable > 0) {
        await executeStockCommand({
          orgId: actor.orgId, actorId: actor.userId, orderId, productId,
          kind: 'release', units: releasable, reason: input.reason.trim(),
          eventKey: stockKey('pcancel', input.key, productId),
        }, session);
      }
      await reservations.updateOne(
        { orgId: actor.orgId, orderId, productId },
        { $inc: { canceledUnits: units }, $setOnInsert: { orgId: actor.orgId, orderId, productId, reservedUnits: 0, fulfilledUnits: 0, returnedUnits: 0 } },
        { upsert: true, session },
      );
      canceled.push({ productId, canceled: units, released: releasable });
    }
    if (!canceled.length) throw new StockConflict('Nothing unfulfilled remains to cancel');

    const freshAllocations = await loadAllocations(actor, orderId, session);
    // fulfillmentStatus subtracts canceledUnits itself; pass original ordered qtys.
    const orderedLines = [...orderedByProduct.entries()].map(([productId, quantity]) => ({ productId, quantity }));
    const anyRemaining = orderedLines.some(line =>
      line.quantity - (freshAllocations.find(row => row.productId === line.productId)?.canceledUnits ?? 0) > 0);
    let status: string;
    if (!anyRemaining) {
      const anyFulfilled = freshAllocations.some(row => row.fulfilledUnits > 0);
      status = anyFulfilled ? 'fulfilled' : 'canceled';
    } else {
      status = fulfillmentStatus(orderedLines, freshAllocations);
    }
    let statusTransitionSkipped = false;
    if (status !== order.status) {
      if (allowedOrderTransitions(order.status).includes(status as never)) {
        await Order.updateOne(
          { _id: order._id, orgId: actor.orgId, status: order.status },
          { $set: { status } },
          { session },
        );
      } else {
        // e.g. partially fulfilled with everything else canceled: the
        // lifecycle has no terminal state for it, so keep the shipped
        // status and surface the computed outcome instead of forcing one.
        statusTransitionSkipped = true;
        status = order.status;
      }
    }

    const warnings: string[] = [];
    if (statusTransitionSkipped) warnings.push('Order status kept: lifecycle has no terminal state for partially fulfilled with all remaining units canceled');
    if (order.appliedCoupon) warnings.push('Coupon benefit was not reversed by partial cancellation; settle via returns/adjustment workflow');

    const summary = { orderId, canceled, status, warnings, dedup: false };
    await requests.insertOne({
      orgId: actor.orgId, requestKey: input.key, requestHash, summary, createdAt: new Date(),
    } as never, { session });
    await timeline(actor, orderId, 'order.partially_cancelled', input.reason.trim(), session);
    return summary;
  });
}

/**
 * Rotate the public tracking link for an order. Only the token hash is
 * stored; the bearer URL is returned once to the authorized requester.
 * A repeated idempotency key never re-issues (the raw token is gone).
 */
export async function rotateTrackingLink(actor: OperationActor, orderId: string, input: { key: string }) {
  capability(actor, 'orders:write');
  requireKey(input.key);
  const requestHash = hash({ orderId });
  return transaction(async session => {
    const db = mongoose.connection.db!;
    const rotations = db.collection('tracking_link_rotations');
    const existing = await rotations.findOne({ orgId: actor.orgId, requestKey: input.key }, { session });
    if (existing) {
      if (existing.requestHash !== requestHash) throw new StockConflict('Tracking rotation key has a different intent');
      return { dedup: true, trackingPath: null as string | null };
    }
    if (!mongoose.isValidObjectId(orderId)) throw new StockConflict('Invalid order ID', 400);
    await lockOrder(actor, orderId, session);
    const credential = createTrackingCredential();
    await Order.updateOne(
      { _id: orderId, orgId: actor.orgId },
      { $set: { trackingTokenHash: credential.tokenHash } },
      { session },
    );
    await rotations.insertOne({
      orgId: actor.orgId, orderId, requestKey: input.key, requestHash,
      tokenHash: credential.tokenHash, rotatedBy: actor.userId, createdAt: new Date(),
    } as never, { session });
    await timeline(actor, orderId, 'tracking_link.rotated', 'Public tracking link rotated', session);
    return { dedup: false, trackingPath: `/track-order/${credential.token}` };
  });
}

/**
 * Settle a credit memo through the configured adapter. The adapter call runs
 * outside any transaction with the credit id as its idempotency key; the
 * recorded settlement state (pending/confirmed/failed) is the local truth —
 * a manual adapter records a reference and does not move external money.
 */
export async function settleCreditMemo(
  actor: OperationActor,
  orderId: string,
  input: { creditId?: string; creditRequestKey?: string; key: string; reference?: string },
  adapter: SettlementAdapter = resolveSettlementAdapter(),
) {
  capability(actor, 'returns:approve');
  requireKey(input.key);
  await dbConnect();
  const credits = mongoose.connection.db!.collection<CreditMemo>('financial_credits');
  const filter: Record<string, unknown> = { orgId: actor.orgId, orderId };
  if (input.creditId) filter._id = input.creditId;
  else if (input.creditRequestKey) filter.requestKey = input.creditRequestKey;
  else throw new StockConflict('creditId or creditRequestKey is required', 400);

  const credit = await credits.findOne(filter as never);
  if (!credit) throw new StockConflict('Credit memo not found', 404);
  const settlement = credit.settlement ?? { status: 'pending' as const, attempts: 0, requestKeys: [] as string[], updatedAt: new Date() };
  if ((settlement.requestKeys ?? []).includes(input.key)) {
    return { creditId: String((credit as any)._id), settlement, dedup: true };
  }
  if (settlement.status === 'confirmed') {
    throw new StockConflict('Credit memo is already settled');
  }

  const requestKey = String((credit as any)._id);
  let nextSettlement: NonNullable<CreditMemo['settlement']>;
  try {
    const settled = await adapter.settle({
      requestKey,
      creditId: requestKey,
      orgId: actor.orgId,
      orderId,
      amountMinor: credit.amountMinor,
      currency: credit.currency,
      reference: input.reference,
    });
    nextSettlement = {
      status: 'confirmed',
      attempts: Number(settlement.attempts ?? 0) + 1,
      reference: settled.reference,
      provider: settled.provider,
      requestKeys: [...(settlement.requestKeys ?? []), input.key],
      updatedAt: new Date(),
    };
  } catch (error) {
    nextSettlement = {
      status: 'failed',
      attempts: Number(settlement.attempts ?? 0) + 1,
      lastError: String(error instanceof Error ? error.message : error).slice(0, 500),
      requestKeys: [...(settlement.requestKeys ?? []), input.key],
      updatedAt: new Date(),
    };
  }
  await credits.updateOne(
    { _id: (credit as any)._id, orgId: actor.orgId },
    { $set: { settlement: nextSettlement } },
  );
  return { creditId: requestKey, settlement: nextSettlement, dedup: false };
}

export type QuarantineDisposition = 'release' | 'scrap' | 'rework';

/**
 * Dispose quarantined stock under inspection authority (returns approver):
 * release back to available, scrap (removes physical stock), or rework
 * (returns to available after repair). Every disposition is an audited
 * stock movement; quarantined units can never be reserved meanwhile.
 */
export async function disposeQuarantine(
  actor: OperationActor,
  productId: string,
  input: { disposition: QuarantineDisposition; units: number; reason: string; key: string },
) {
  // Inspection authority is the returns approver; plain warehouse staff
  // cannot decide the fate of quarantined goods.
  capability(actor, 'returns:approve');
  requiredText(input.reason, 'disposition reason'); requireKey(input.key);
  if (!mongoose.isValidObjectId(productId)) throw new StockConflict('Invalid product ID', 400);
  if (!Number.isSafeInteger(input.units) || input.units < 1 || input.units > 100_000) {
    throw new StockConflict('Disposition units must be a positive whole quantity', 400);
  }
  const kind = {
    release: 'quarantine_release',
    scrap: 'quarantine_scrap',
    rework: 'quarantine_rework',
  }[input.disposition] as 'quarantine_release' | 'quarantine_scrap' | 'quarantine_rework';
  if (!kind) throw new StockConflict('Invalid quarantine disposition', 400);
  return executeStockCommand({
    orgId: actor.orgId, actorId: actor.userId, productId,
    kind, units: input.units, reason: input.reason.trim(),
    eventKey: stockKey('quarantine', input.key, productId),
  });
}

/**
 * Archive a SKU without deleting movement history. Refused while stock is
 * reserved or quarantined; archived SKUs cannot be reserved or received,
 * but quarantine disposition and damaged returns still operate on the
 * physical goods.
 */
export async function archiveSku(
  actor: OperationActor,
  productId: string,
  input: { reason: string; key: string },
) {
  capability(actor, 'inventory:write');
  requiredText(input.reason, 'archive reason'); requireKey(input.key);
  if (!mongoose.isValidObjectId(productId)) throw new StockConflict('Invalid product ID', 400);
  const requestHash = hash({ productId, reason: input.reason.trim() });
  return transaction(async session => {
    const db = mongoose.connection.db!;
    const requests = db.collection('sku_archive_requests');
    const existing = await requests.findOne({ orgId: actor.orgId, requestKey: input.key }, { session });
    if (existing) {
      if (existing.requestHash !== requestHash) throw new StockConflict('Archive key has a different intent');
      return { archived: true, dedup: true };
    }
    const stock = await Inventory.findOne({ _id: productId, orgId: actor.orgId }).session(session);
    if (!stock) throw new StockConflict('Inventory item not found', 404);
    if (stock.archived) return { archived: true, dedup: true };
    if ((stock.reservedQuantity ?? 0) > 0) throw new StockConflict('Cannot archive a SKU with reserved stock');
    if ((stock.quarantinedQuantity ?? 0) > 0) throw new StockConflict('Dispose quarantined stock before archiving');
    const openReservations = await db.collection('inventory_reservations')
      .countDocuments({ orgId: actor.orgId, productId, reservedUnits: { $gt: 0 } } as never, { session });
    if (openReservations > 0) throw new StockConflict('Cannot archive a SKU with open order reservations');
    const updated = await Inventory.updateOne(
      { _id: productId, orgId: actor.orgId, __v: (stock as any).__v },
      { $set: { archived: true, archivedAt: new Date(), archiveReason: input.reason.trim() }, $inc: { __v: 1 } },
      { session },
    );
    if ((updated as { modifiedCount?: number }).modifiedCount !== 1) {
      throw new StockConflict('SKU changed during archival; reload and retry');
    }
    await requests.insertOne({
      orgId: actor.orgId, requestKey: input.key, requestHash, productId, createdAt: new Date(),
    } as never, { session });
    return { archived: true, dedup: false };
  });
}
