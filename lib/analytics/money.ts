/**
 * Snapshot-based money rules for every report (P0/P1 monetary consistency).
 *
 * - Booked value comes only from the order's own price snapshot
 *   (`pricing.finalMinor`, INR) or per-line `lineValueMinor` snapshots.
 * - Today's catalog price is never joined onto history, and no fallback
 *   unit price (₹50 or otherwise) is ever invented.
 * - Unverified orders/lines are excluded from totals and counted in
 *   coverage, so incomplete totals stay labeled subtotals.
 * - Quantity is never used as a currency proxy.
 */

export interface MoneyCoverage {
  orders: number;
  verifiedOrders: number;
  unverifiedOrders: number;
  canceledOrders: number;
}

export interface BookedSummary {
  currency: 'INR';
  basis: 'booked_gross_snapshot';
  bookedMinor: number;
  coverage: MoneyCoverage;
}

type AnyOrder = Record<string, unknown>;

export function isCanceled(order: AnyOrder): boolean {
  return order?.status === 'canceled';
}

/** Verified booked gross (minor units) for one order, or null when unverified. */
export function orderBookedMinor(order: AnyOrder): number | null {
  const pricing = order?.pricing as Record<string, unknown> | undefined;
  if (pricing && typeof pricing === 'object') {
    if (pricing.currency != null && pricing.currency !== 'INR') return null;
    const finalMinor = pricing.finalMinor;
    if (Number.isSafeInteger(finalMinor) && (finalMinor as number) >= 0) {
      const discount = Number.isSafeInteger(pricing.discountMinor) ? (pricing.discountMinor as number) : 0;
      return (finalMinor as number) + discount;
    }
    return null;
  }
  return null;
}

/** Verified booked value for one order line, or null when no snapshot exists. */
export function lineBookedMinor(line: AnyOrder): number | null {
  const value = line?.lineValueMinor;
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

export function summarizeBooked(orders: AnyOrder[]): BookedSummary {
  let bookedMinor = 0;
  let verifiedOrders = 0;
  let canceledOrders = 0;
  for (const order of orders) {
    if (isCanceled(order)) {
      canceledOrders += 1;
      continue;
    }
    const value = orderBookedMinor(order);
    if (value !== null) {
      bookedMinor += value;
      verifiedOrders += 1;
    }
  }
  return {
    currency: 'INR',
    basis: 'booked_gross_snapshot',
    bookedMinor,
    coverage: {
      orders: orders.length,
      verifiedOrders,
      unverifiedOrders: orders.length - verifiedOrders - canceledOrders,
      canceledOrders,
    },
  };
}

/** Per-product booked totals from line snapshots only (verified lines). */
export function summarizeProductBooked(
  orders: AnyOrder[],
): { byProduct: Map<string, { units: number; bookedMinor: number }>; unverifiedLines: number } {
  const byProduct = new Map<string, { units: number; bookedMinor: number }>();
  let unverifiedLines = 0;
  for (const order of orders) {
    if (isCanceled(order)) continue;
    const lines = (Array.isArray(order.products) ? order.products : []) as Array<Record<string, unknown>>;
    for (const line of lines) {
      const name = String(line?.name ?? '').trim();
      if (!name) continue;
      const entry = byProduct.get(name) ?? { units: 0, bookedMinor: 0 };
      const quantity = line.quantity;
      entry.units += Number.isSafeInteger(quantity) ? (quantity as number) : 0;
      const value = lineBookedMinor(line);
      if (value !== null) entry.bookedMinor += value;
      else unverifiedLines += 1;
      byProduct.set(name, entry);
    }
  }
  return { byProduct, unverifiedLines };
}
