/** @jest-environment node */
jest.unmock('mongodb');
import { NextRequest } from 'next/server';
import {
  orderBookedMinor,
  summarizeBooked,
  summarizeProductBooked,
} from '../lib/analytics/money';
import { computeSignals } from '../lib/promotions/eligibility';
import { GET } from '../app/api/product-analytics/route';
import { Order } from '@/models/Order';
import { requireWorkspace, AuthorizationError } from '@/lib/auth';
import { getProductAnalyticsReadModel } from '@/lib/analytics/read-models';

jest.mock('@/models/Order', () => ({ Order: { find: jest.fn() } }));
jest.mock('@/lib/analytics/read-models', () => ({ getProductAnalyticsReadModel: jest.fn() }));
jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn(async () => ({ connection: { db: {} } })) }));
jest.mock('@/lib/auth', () => ({
  requireWorkspace: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

const TODAY = new Date().toISOString().slice(0, 10);
const verified = {
  _id: 'o1', date: TODAY, status: 'fulfilled',
  pricing: { finalMinor: 9000, discountMinor: 1000, currency: 'INR' },
  products: [{ name: 'Rice', quantity: 2, lineValueMinor: 5000 }, { name: 'Sugar', quantity: 1, lineValueMinor: 5000 }],
};
const canceled = { ...verified, _id: 'o2', status: 'canceled' };
const legacy = {
  _id: 'o3', date: TODAY, status: 'pending fulfillment',
  products: [{ name: 'Rice', quantity: 3 }, { name: 'Wheat', quantity: 1, lineValueMinor: 700 }],
};
const foreignCurrency = {
  _id: 'o4', date: '2026-11-21', status: 'fulfilled',
  pricing: { finalMinor: 100, currency: 'USD' },
  products: [],
};

describe('snapshot money helpers', () => {
  test('booked gross is final plus discount from the snapshot only', () => {
    expect(orderBookedMinor(verified)).toBe(10000);
    expect(orderBookedMinor(legacy)).toBeNull();
    expect(orderBookedMinor(foreignCurrency)).toBeNull();
  });

  test('summaries exclude canceled/unverified and count them in coverage', () => {
    const summary = summarizeBooked([verified, canceled, legacy, foreignCurrency] as never);
    expect(summary.bookedMinor).toBe(10000);
    expect(summary.coverage).toEqual({
      orders: 4, verifiedOrders: 1, unverifiedOrders: 2, canceledOrders: 1,
    });
    expect(summary.currency).toBe('INR');
    expect(summary.basis).toBe('booked_gross_snapshot');
  });

  test('product totals use line snapshots; unverified lines are counted, not estimated', () => {
    const { byProduct, unverifiedLines } = summarizeProductBooked([verified, legacy, canceled] as never);
    expect(byProduct.get('Rice')).toEqual({ units: 5, bookedMinor: 5000 });
    expect(byProduct.get('Sugar')).toEqual({ units: 1, bookedMinor: 5000 });
    expect(byProduct.get('Wheat')).toEqual({ units: 1, bookedMinor: 700 });
    expect(unverifiedLines).toBe(1);
  });
});

describe('RFM monetary signals', () => {
  test('uses pricing snapshots and never invents a unit price', () => {
    const sig = computeSignals({
      orgId: 'org_a', email: 'a@x.com', emailNormalized: 'a@x.com', name: 'A',
      orders: [
        {
          orderedAt: new Date('2026-01-01'), date: '2026-01-01', time: '10:00',
          pricing: { finalMinor: 9000, discountMinor: 1000, currency: 'INR' },
          products: [{ quantity: 2 }],
        },
        {
          orderedAt: new Date('2026-02-01'), date: '2026-02-01', time: '10:00',
          products: [{ quantity: 4 }],
        },
      ],
    }, { now: new Date('2026-03-01') });
    expect(sig.monetaryValueMinor).toBe(10000);
    expect(sig.monetaryUnits).toBe(6);
    expect(sig.priceEstimated).toBe(true);
  });
});

describe('product analytics route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (requireWorkspace as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'u1', role: 'admin' });
    // Rollup read model for the same fixtures: canceled order excluded,
    // legacy Rice line contributes units but no booked value.
    (getProductAnalyticsReadModel as jest.Mock).mockResolvedValue({
      byProduct: new Map([
        ['Rice', { units: 5, bookedMinor: 5000, orders: 2, lastDate: TODAY }],
        ['Sugar', { units: 1, bookedMinor: 5000, orders: 1, lastDate: TODAY }],
        ['Wheat', { units: 1, bookedMinor: 0, orders: 1, lastDate: TODAY }],
      ]),
      byDate: new Map([[TODAY, { units: 7, bookedMinor: 10000 }]]),
      coverage: { orders: 3, verifiedOrders: 1, unverifiedOrders: 1, canceledOrders: 1, unverifiedLines: 1 },
      completeness: {
        complete: true, source: 'daily_sales_rollup+orders_coverage_aggregation', sourceVersion: 2,
        generatedFromOrders: 3, rollupUpdatedAt: new Date().toISOString(), stale: false, scoped: false,
        reconciliation: { rollupUnits: 7, orderLineUnits: 7, rollupBookedMinor: 10000, orderBookedMinor: 10000, matched: true },
      },
    });
  });

  test('revenue comes from snapshots, never today catalog prices or fallbacks', async () => {
    const response = await GET(new NextRequest('https://app.example/api/product-analytics?days=30'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.currency).toBe('INR');
    expect(body.basis).toBe('booked_gross_snapshot');
    expect(body.coverage).toMatchObject({ orders: 3, verifiedOrders: 1, unverifiedOrders: 1, canceledOrders: 1 });
    expect(body.completeness).toMatchObject({ complete: true, sourceVersion: 2 });
    const revenueDataset = body.productSales.datasets.find((d: any) => d.label.includes('Revenue'));
    const labels: string[] = body.productSales.labels;
    const riceIndex = labels.findIndex((l) => l.startsWith('Rice'));
    // Rice: 5000 (verified line) + 0 (legacy line has no snapshot) = ₹50.00, not qty×catalog or qty×50.
    expect(revenueDataset.data[riceIndex]).toBe(50);
    expect(body.revenuePerDay.revenues.reduce((a: number, b: number) => a + b, 0)).toBe(100);
  });

  test('denies unauthenticated callers', async () => {
    (requireWorkspace as jest.Mock).mockRejectedValue(new AuthorizationError('Unauthorized', 401));
    const response = await GET(new NextRequest('https://app.example/api/product-analytics'));
    expect(response.status).toBe(401);
  });
});
