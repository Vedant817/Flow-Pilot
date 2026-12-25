export type CarrierShipmentStatus =
  | 'label_created'
  | 'shipped'
  | 'out_for_delivery'
  | 'attempted'
  | 'delivered'
  | 'exception'
  | 'returned_to_sender';

/** Forward-only progress ranks; exceptions are side states, not regressions. */
const RANK: Partial<Record<CarrierShipmentStatus, number>> = {
  label_created: 0,
  shipped: 1,
  out_for_delivery: 2,
  attempted: 3,
  delivered: 4,
};

export const CARRIER_STATUSES: CarrierShipmentStatus[] = [
  'label_created', 'shipped', 'out_for_delivery', 'attempted', 'delivered', 'exception', 'returned_to_sender',
];

export function isCarrierStatus(value: unknown): value is CarrierShipmentStatus {
  return typeof value === 'string' && (CARRIER_STATUSES as string[]).includes(value);
}

/**
 * Decide whether an incoming carrier event may move the shipment status.
 * Delivered is terminal; lower-ranked or out-of-order events are recorded
 * for audit but never regress the stored status.
 */
export function applyStatusTransition(
  current: string,
  next: CarrierShipmentStatus,
): { applied: boolean; status: string; reason?: string } {
  if (current === next) return { applied: false, status: current, reason: 'duplicate_status' };
  if (current === 'delivered') return { applied: false, status: current, reason: 'already_delivered' };
  if (current === 'returned_to_sender') return { applied: false, status: current, reason: 'already_returned' };

  const currentRank = RANK[current as CarrierShipmentStatus];
  const nextRank = RANK[next];

  if (next === 'exception') {
    return { applied: true, status: 'exception' };
  }
  if (next === 'returned_to_sender') {
    if (current === 'attempted' || current === 'exception' || current === 'out_for_delivery') {
      return { applied: true, status: 'returned_to_sender' };
    }
    return { applied: false, status: current, reason: 'return_requires_attempt' };
  }
  if (currentRank === undefined) {
    // From exception, only forward progress resumes movement.
    if (nextRank !== undefined && nextRank >= 2) return { applied: true, status: next };
    return { applied: false, status: current, reason: 'exception_recovery_requires_dispatch' };
  }
  if (nextRank === undefined || nextRank <= currentRank) {
    return { applied: false, status: current, reason: 'out_of_order_regression' };
  }
  return { applied: true, status: next };
}
