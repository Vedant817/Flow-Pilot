/** @jest-environment node */
jest.unmock('mongodb');

import {
  getDeadstockSalesReadModel,
  getProductAnalyticsReadModel,
} from '../lib/analytics/read-models';

function fakeDb(facets: Record<string, unknown>) {
  return {
    collection: (name: string) => ({
      aggregate: () => ({
        toArray: async () => [facets[name]],
      }),
    }),
  } as never;
}

const NOW = new Date('2026-11-25T12:00:00.000Z');
const TODAY = '2026-11-25';

function coverageFacet(lineUnits = 10, lineBooked = 7000) {
  return {
    counts: [{ orders: 3, verifiedOrders: 1, canceledOrders: 1 }],
    lines: [{ units: lineUnits, bookedMinor: lineBooked, unverifiedLines: 1 }],
  };
}

describe('product analytics read model', () => {
  test('maps rollup facets and reports matched completeness', async () => {
    const db = fakeDb({
      daily_sales_rollup: {
        byProduct: [
          { _id: 'Rice', units: 7, bookedMinor: 7000, orders: 2, lastDate: TODAY },
          { _id: 'Wheat', units: 3, bookedMinor: 0, orders: 1, lastDate: TODAY },
        ],
        byDate: [{ _id: TODAY, units: 10, bookedMinor: 7000 }],
        freshness: [{ maxUpdatedAt: new Date(NOW.getTime() - 60_000), docs: 2 }],
      },
      orders: coverageFacet(),
    });
    const model = await getProductAnalyticsReadModel(db, 'org_a', { since: '2026-10-26', now: NOW });
    expect(model.byProduct.get('Rice')).toMatchObject({ units: 7, bookedMinor: 7000, orders: 2, lastDate: TODAY });
    expect(model.byDate.get(TODAY)).toEqual({ units: 10, bookedMinor: 7000 });
    expect(model.coverage).toEqual({
      orders: 3, verifiedOrders: 1, unverifiedOrders: 1, canceledOrders: 1, unverifiedLines: 1,
    });
    expect(model.completeness).toMatchObject({
      complete: true,
      stale: false,
      scoped: false,
      sourceVersion: 2,
      reconciliation: { rollupUnits: 10, orderLineUnits: 10, rollupBookedMinor: 7000, orderBookedMinor: 7000, matched: true },
    });
  });

  test('stale rollups and reconciliation mismatches are explicit, not silent', async () => {
    const db = fakeDb({
      daily_sales_rollup: {
        byProduct: [{ _id: 'Rice', units: 4, bookedMinor: 1000, orders: 1, lastDate: TODAY }],
        byDate: [{ _id: TODAY, units: 4, bookedMinor: 1000 }],
        freshness: [{ maxUpdatedAt: new Date(NOW.getTime() - 2 * 86_400_000), docs: 1 }],
      },
      orders: coverageFacet(),
    });
    const model = await getProductAnalyticsReadModel(db, 'org_a', { since: '2026-10-26', now: NOW });
    expect(model.completeness.complete).toBe(false);
    expect(model.completeness.stale).toBe(true);
    expect(model.completeness.reconciliation.matched).toBe(false);
  });
});

describe('deadstock sales read model', () => {
  test('builds per-product daily series scoped to requested products', async () => {
    const db = fakeDb({
      daily_sales_rollup: {
        byProduct: [
          { _id: 'Rice', units: 9, bookedMinor: 900, orders: 3, lastDate: TODAY },
        ],
        series: [
          { _id: { product: 'Rice', date: '2026-11-20' }, quantity: 4 },
          { _id: { product: 'Rice', date: TODAY }, quantity: 5 },
          { _id: { product: 'Other', date: TODAY }, quantity: 99 },
        ],
        freshness: [{ maxUpdatedAt: NOW }],
      },
      orders: coverageFacet(),
    });
    const model = await getDeadstockSalesReadModel(db, 'org_a', {
      since: '2026-05-29',
      productNames: ['Rice'],
      now: NOW,
    });
    const rice = model.byProduct.get('Rice')!;
    expect(rice).toMatchObject({ totalSold: 9, orderOccurrences: 3, lastSaleDate: TODAY });
    expect(rice.salesHistory).toEqual([
      { date: '2026-11-20', quantity: 4 },
      { date: TODAY, quantity: 5 },
    ]);
    expect(model.byProduct.has('Other')).toBe(false);
    expect(model.completeness).toMatchObject({ scoped: true, stale: false, complete: true });
  });
});
