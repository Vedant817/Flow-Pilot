import { StockConflict } from '@/lib/inventory/ledger';

export function fulfillmentStatus(
  lines: Array<{ productId?: string; quantity: number }>,
  allocations: Array<{ productId: string; fulfilledUnits: number; canceledUnits?: number }>
): 'pending fulfillment' | 'partially fulfilled' | 'fulfilled' {
  const required = new Map<string, number>();
  for (const line of lines) {
    if (!line.productId || !Number.isSafeInteger(line.quantity) || line.quantity < 1) {
      throw new StockConflict('Canonical catalog mapping is required before fulfillment');
    }
    required.set(line.productId, (required.get(line.productId) ?? 0) + line.quantity);
  }
  if (!required.size) throw new StockConflict('Order has no fulfillable lines');
  const shipped = new Map<string, number>();
  for (const allocation of allocations) {
    const canceled = allocation.canceledUnits ?? 0;
    if (!required.has(allocation.productId) || !Number.isSafeInteger(allocation.fulfilledUnits) ||
      allocation.fulfilledUnits < 0 || !Number.isSafeInteger(canceled) || canceled < 0 ||
      shipped.has(allocation.productId)) throw new StockConflict('Invalid fulfillment allocation data');
    shipped.set(allocation.productId, allocation.fulfilledUnits);
    // Canceled unfulfilled units leave the obligation: fulfilled may not
    // exceed what remains after cancellation.
    const effectiveRequired = required.get(allocation.productId)! - canceled;
    if (effectiveRequired < 0) throw new StockConflict('Canceled units exceed ordered units');
    if (allocation.fulfilledUnits > effectiveRequired) throw new StockConflict('Fulfillment exceeds ordered units');
    required.set(allocation.productId, effectiveRequired);
  }
  const effective = [...required].filter(([, count]) => count > 0);
  if (effective.length === 0) return 'fulfilled';
  if (effective.every(([id, count]) => shipped.get(id) === count)) return 'fulfilled';
  return [...shipped.values()].some(count => count > 0) ? 'partially fulfilled' : 'pending fulfillment';
}

/** Pure allocation plan for one line: reserve what is available, short the rest. */
export function planAllocation(input: {
  ordered: number;
  reserved: number;
  fulfilled: number;
  canceled: number;
  available: number;
}): { allocate: number; shortage: number; remaining: number } {
  const remaining = Math.max(0, input.ordered - input.canceled - input.fulfilled - input.reserved);
  const allocate = Math.min(remaining, Math.max(0, input.available));
  return { allocate, shortage: remaining - allocate, remaining };
}
