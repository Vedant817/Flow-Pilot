export type StockMovementKind =
  | 'receipt' | 'adjustment' | 'reserve' | 'release' | 'fulfill' | 'return' | 'return_damaged'
  | 'quarantine_release' | 'quarantine_scrap' | 'quarantine_rework';
export type StockBalance = { quantity: number; reservedQuantity: number; quarantinedQuantity?: number };
export type StockPlan = StockBalance & { quantityDelta: number; reservedDelta: number; quarantinedDelta: number };

export class StockConflict extends Error {
  constructor(message: string, public readonly status = 409) { super(message); this.name = 'StockConflict'; }
}

export function planStockMovement(balance: StockBalance, kind: StockMovementKind, units: number): StockPlan {
  const quantity = balance.quantity;
  const reservedQuantity = balance.reservedQuantity;
  const quarantinedQuantity = balance.quarantinedQuantity ?? 0;
  if (!Number.isSafeInteger(quantity) || !Number.isSafeInteger(reservedQuantity) ||
    !Number.isSafeInteger(quarantinedQuantity) ||
    quantity < 0 || reservedQuantity < 0 || quarantinedQuantity < 0 ||
    reservedQuantity + quarantinedQuantity > quantity) throw new StockConflict('Invalid stored stock balances');
  if (!Number.isSafeInteger(units) || units === 0 || (kind !== 'adjustment' && units < 0)) {
    throw new StockConflict('Movement quantity must be a positive integer (signed nonzero integer for adjustments)', 400);
  }
  let quantityDelta = 0;
  let reservedDelta = 0;
  let quarantinedDelta = 0;
  switch (kind) {
    case 'receipt': case 'return': quantityDelta = units; break;
    case 'return_damaged': quarantinedDelta = units; break;
    case 'quarantine_release':
    case 'quarantine_rework':
      if (quarantinedQuantity < units) throw new StockConflict('Insufficient quarantined stock');
      quarantinedDelta = -units; break;
    case 'quarantine_scrap':
      if (quarantinedQuantity < units) throw new StockConflict('Insufficient quarantined stock');
      quarantinedDelta = -units;
      quantityDelta = -units; break;
    case 'adjustment': quantityDelta = units; break;
    case 'reserve':
      // Quarantined units are never available to promise.
      if (quantity - reservedQuantity - quarantinedQuantity < units) throw new StockConflict('Insufficient available stock');
      reservedDelta = units; break;
    case 'release': case 'fulfill':
      if (reservedQuantity < units) throw new StockConflict('Insufficient reserved stock');
      reservedDelta = -units;
      if (kind === 'fulfill') quantityDelta = -units;
      break;
    default: throw new StockConflict('Unsupported stock movement', 400);
  }
  const nextQuantity = quantity + quantityDelta;
  const nextReserved = reservedQuantity + reservedDelta;
  const nextQuarantined = quarantinedQuantity + quarantinedDelta;
  if (!Number.isSafeInteger(nextQuantity) || !Number.isSafeInteger(nextReserved) ||
    !Number.isSafeInteger(nextQuarantined)) throw new StockConflict('Stock exceeds safe integer range', 400);
  if (nextQuantity < nextReserved + nextQuarantined || nextQuantity < 0) {
    throw new StockConflict('Adjustment would consume reserved or quarantined stock');
  }
  return {
    quantity: nextQuantity,
    reservedQuantity: nextReserved,
    quarantinedQuantity: nextQuarantined,
    quantityDelta,
    reservedDelta,
    quarantinedDelta,
  };
}
