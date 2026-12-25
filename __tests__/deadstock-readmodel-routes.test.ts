/** @jest-environment node */
jest.unmock('mongodb');

jest.mock('@/lib/mongodb', () => ({
  __esModule: true,
  default: jest.fn(async () => ({ connection: { db: {} } })),
}));
jest.mock('@/lib/auth', () => ({
  requireWorkspace: jest.fn(async () => ({ orgId: 'org_a', userId: 'u1', role: 'admin' })),
  requirePermission: jest.fn(async () => ({ orgId: 'org_a', userId: 'u1', role: 'admin' })),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
jest.mock('@/models/Inventory', () => ({ Inventory: { find: jest.fn() } }));
jest.mock('@/lib/analytics/read-models', () => ({ getDeadstockSalesReadModel: jest.fn() }));

import { NextRequest } from 'next/server';
import { GET as deadstocks } from '../app/api/analytics/deadstocks/route';
import { GET as priceAdj } from '../app/api/analytics/priceAdj/route';
import { Inventory } from '@/models/Inventory';
import { getDeadstockSalesReadModel } from '@/lib/analytics/read-models';

const item = {
  _id: '507f1f77bcf86cd799439011',
  name: 'Rice',
  category: 'Grains',
  quantity: 100,
  price: 500,
  stock_alert_level: 5,
  warehouse_location: 'Pune WH',
};

const completeness = {
  complete: true,
  source: 'daily_sales_rollup+orders_coverage_aggregation',
  sourceVersion: 2,
  generatedFromOrders: 3,
  rollupUpdatedAt: new Date().toISOString(),
  stale: false,
  scoped: true,
  reconciliation: { rollupUnits: 10, orderLineUnits: 10, rollupBookedMinor: 0, orderBookedMinor: 0, matched: true },
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (Inventory.find as jest.Mock).mockReturnValue({
    limit: () => ({ lean: async () => [item] }),
  });
});

test('deadstocks route reads sales from the rollup read model', async () => {
  (getDeadstockSalesReadModel as jest.Mock).mockResolvedValue({
    byProduct: new Map([['Rice', {
      totalSold: 10,
      orderOccurrences: 2,
      lastSaleDate: '2026-01-01',
      salesHistory: [{ date: '2026-01-01', quantity: 10 }],
    }]]),
    completeness,
  });
  const response = await deadstocks(new NextRequest('https://app.example/api/analytics/deadstocks?days=90'));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.completeness).toMatchObject({ complete: true, scoped: true });
  expect(body.deadstock_analysis.summary.total_items_analyzed).toBe(1);
  expect(body.deadstock_analysis.critical_deadstock[0]).toMatchObject({
    productName: 'Rice',
    totalQuantitySold: 10,
    lastSaleDate: '2026-01-01',
  });
  expect(getDeadstockSalesReadModel).toHaveBeenCalledWith(expect.anything(), 'org_a', expect.objectContaining({
    productNames: ['Rice'],
  }));
});

test('price adjustment route reads demand from the rollup read model', async () => {
  (getDeadstockSalesReadModel as jest.Mock).mockResolvedValue({
    byProduct: new Map([['Rice', {
      totalSold: 120,
      orderOccurrences: 12,
      lastSaleDate: '2026-12-24',
      salesHistory: Array.from({ length: 12 }, () => ({ date: '2026-12-24', quantity: 10 })),
    }]]),
    completeness,
  });
  const response = await priceAdj();
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.completeness).toMatchObject({ complete: true, scoped: true });
  expect(body['Pricing Suggestions'].total_products_analyzed).toBe(1);
  expect(body['Pricing Suggestions'].pricing_recommendations[0]).toMatchObject({ Product: 'Rice' });
});
