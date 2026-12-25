import { applyStatusTransition, isCarrierStatus, type CarrierShipmentStatus } from './tracking';

export interface TrackingEventInput {
  orgId: string;
  shipmentId: string;
  webhookId: string;
  status: CarrierShipmentStatus;
  at?: Date;
  note?: string;
}

interface EventCollection {
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>;
}

export interface TrackingDb {
  collection(name: string): EventCollection;
}

export interface ApplyResult {
  applied: boolean;
  duplicate: boolean;
  status: string;
  reason?: string;
}

function duplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code?: unknown }).code === 11000;
}

/**
 * Record a carrier tracking event and advance the shipment status only when
 * the transition is forward (see tracking.ts). Duplicate webhook ids are
 * acknowledged without re-applying; out-of-order events stay in the audit
 * trail with applied=false.
 */
export async function applyTrackingEvent(
  db: TrackingDb,
  input: TrackingEventInput,
): Promise<ApplyResult> {
  if (!isCarrierStatus(input.status)) {
    return { applied: false, duplicate: false, status: '', reason: 'unknown_status' };
  }
  const shipments = db.collection('shipments');
  const shipment = await shipments.findOne({ _id: input.shipmentId, orgId: input.orgId });
  if (!shipment) {
    return { applied: false, duplicate: false, status: '', reason: 'shipment_not_found' };
  }

  const transition = applyStatusTransition(String(shipment.status ?? 'shipped'), input.status);
  const eventDoc: Record<string, unknown> = {
    orgId: input.orgId,
    shipmentId: input.shipmentId,
    webhookId: input.webhookId,
    status: input.status,
    at: input.at ?? new Date(),
    note: input.note?.slice(0, 500),
    applied: transition.applied,
    ...(transition.reason ? { ignoreReason: transition.reason } : {}),
    createdAt: new Date(),
  };

  try {
    await db.collection('shipment_tracking_events').insertOne(eventDoc);
  } catch (error) {
    if (duplicateKey(error)) {
      return { applied: false, duplicate: true, status: String(shipment.status), reason: 'duplicate_webhook' };
    }
    throw error;
  }

  if (transition.applied) {
    await shipments.updateOne(
      { _id: input.shipmentId, orgId: input.orgId },
      {
        $set: {
          status: transition.status,
          ...(transition.status === 'delivered' ? { deliveredAt: input.at ?? new Date() } : {}),
        },
      },
    );
  }
  return { applied: transition.applied, duplicate: false, status: transition.status, reason: transition.reason };
}
