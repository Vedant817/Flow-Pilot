/** @jest-environment node */
jest.unmock('mongodb');
jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

import { NextRequest } from 'next/server';
import { GET } from '../app/api/customer-analytics/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, AuthorizationError } from '@/lib/auth';

describe('customer analytics aggregation', () => {
  const aggregate = jest.fn();
  const find = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'u1', role: 'admin' });
    const today = new Date().toISOString().slice(0, 10);
    const facet = {
      coverage: [{ orders: 4, verifiedOrders: 1, canceledOrders: 1 }],
      trends: [
        { _id: today, count: 2 },
        { _id: '2020-01-01', count: 99 },
      ],
      frequentCustomers: [
        { _id: 'Ada', count: 3 },
        { _id: 'Unknown', count: 1 },
      ],
      topSpenders: [{ _id: 'Ada', bookedMinor: 10049 }],
    };
    aggregate.mockReturnValue({ toArray: async () => [facet] });
    (dbConnect as jest.Mock).mockResolvedValue({
      connection: { db: { collection: () => ({ aggregate, find }) } },
    });
  });
  afterEach(() => jest.restoreAllMocks());

  test('uses a bounded server-side facet instead of loading order documents', async () => {
    const response = await GET(new NextRequest('https://app.example/api/customer-analytics?days=7'));
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(requireCapability).toHaveBeenCalledWith('tenant.analytics.read');
    expect(find).not.toHaveBeenCalled();
    expect(body.coverage).toEqual({ orders: 4, verifiedOrders: 1, unverifiedOrders: 2, canceledOrders: 1 });
    expect(body.completeness).toEqual({ complete: true, scannedOrders: 4, windowDays: 7, source: 'orders' });
    expect(body.frequentCustomers).toEqual({ names: ['Ada', 'Unknown'], counts: [3, 1] });
    expect(body.topSpenders).toEqual({ names: ['Ada'], amounts: [100] });
    expect(body.orderTrends.counts).not.toContain(99);
    expect(body.orderTrends.counts.reduce((a: number, b: number) => a + b, 0)).toBe(2);

    const pipeline = aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toMatchObject({ orgId: 'org_a', date: { $gte: expect.any(String) } });
    expect(JSON.stringify(pipeline)).toContain('$facet');
    expect(JSON.stringify(pipeline)).toContain('bookedMinor');
    expect(JSON.stringify(pipeline)).not.toContain('100000');
  });

  test('denies unauthenticated callers before aggregation', async () => {
    (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Forbidden', 403));
    const response = await GET(new NextRequest('https://app.example/api/customer-analytics'));
    expect(response.status).toBe(403);
    expect(aggregate).not.toHaveBeenCalled();
  });
});
