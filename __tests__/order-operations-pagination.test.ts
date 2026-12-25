/** @jest-environment node */
jest.unmock('mongodb');
jest.mock('../lib/auth', () => ({
  requireWorkspace: jest.fn(async () => ({ orgId: 'org_a', userId: 'user-a', role: 'admin' })),
  requirePermission: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
jest.mock('../lib/mongodb', () => ({ __esModule: true, default: jest.fn(async () => ({})) }));
jest.mock('../lib/orders/operations', () => ({
  createShipment: jest.fn(), markShipmentDelivered: jest.fn(), requestReturn: jest.fn(),
  decideReturn: jest.fn(), receiveReturn: jest.fn(), allocateOrder: jest.fn(),
  cancelUnfulfilled: jest.fn(), rotateTrackingLink: jest.fn(), settleCreditMemo: jest.fn(),
}));
jest.mock('mongoose', () => {
  const raw: Record<string, any> = {
    financial_credits: { find: jest.fn() },
    allocation_shortages: { find: jest.fn() },
  };
  return {
    __esModule: true,
    default: {
      isValidObjectId: () => true,
      connection: { db: { collection: (name: string) => raw[name] } },
      __rawCollections: raw,
    },
  };
});
jest.mock('../models/Order', () => ({ Order: { findOne: jest.fn() } }));
jest.mock('../models/Shipment', () => ({ Shipment: { find: jest.fn() } }));
jest.mock('../models/ReturnAuthorization', () => ({ ReturnAuthorization: { find: jest.fn() } }));

import { NextRequest } from 'next/server';
import mongoose from 'mongoose';
import { ObjectId } from 'mongodb';
import { GET } from '../app/api/orders/[id]/operations/route';
import { Order } from '../models/Order';
import { Shipment } from '../models/Shipment';
import { ReturnAuthorization } from '../models/ReturnAuthorization';

const orderId = '507f1f77bcf86cd7994390aa';
const oid = (n: number) => new ObjectId(`507f1f77bcf86cd7994390${String(n).padStart(2, '0')}`);
const dated = (field: string, n: number) => ({ _id: oid(n), [field]: new Date(Date.now() - n * 1000) });
const chain = (rows: any[]) => {
  const query: any = {
    sort: jest.fn(() => query),
    limit: jest.fn(() => query),
    lean: jest.fn(async () => rows),
    toArray: jest.fn(async () => rows),
  };
  return query;
};

describe('order operation history cursor pagination', () => {
  const raw = (mongoose as any).__rawCollections as Record<string, { find: jest.Mock }>;
  let shipmentQuery: ReturnType<typeof chain>;
  let returnQuery: ReturnType<typeof chain>;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    (Order.findOne as jest.Mock).mockReturnValue({
      select: () => ({ lean: async () => ({ _id: orderId, status: 'pending fulfillment', products: [] }) }),
    });
    shipmentQuery = chain([dated('shippedAt', 1), dated('shippedAt', 2), dated('shippedAt', 3)]);
    returnQuery = chain([dated('requestedAt', 4), dated('requestedAt', 5), dated('requestedAt', 6)]);
    (Shipment.find as jest.Mock).mockReturnValue(shipmentQuery);
    (ReturnAuthorization.find as jest.Mock).mockReturnValue(returnQuery);
    raw.financial_credits.find.mockReturnValue(chain([dated('createdAt', 7), dated('createdAt', 8), dated('createdAt', 9)]));
    raw.allocation_shortages.find.mockReturnValue(chain([dated('updatedAt', 10), dated('updatedAt', 11), dated('updatedAt', 12)]));
  });
  afterEach(() => jest.restoreAllMocks());

  test('each history list is bounded and returns its own next cursor', async () => {
    const response = await GET(
      new NextRequest(`https://app.example/api/orders/${orderId}/operations?limit=2`),
      { params: Promise.resolve({ id: orderId }) },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.shipments).toHaveLength(2);
    expect(body.returns).toHaveLength(2);
    expect(body.credits).toHaveLength(2);
    expect(body.shortages).toHaveLength(2);
    expect(body.nextCursors.shipments).toEqual(expect.any(String));
    expect(body.nextCursors.returns).toEqual(expect.any(String));
    expect(body.nextCursors.credits).toEqual(expect.any(String));
    expect(body.nextCursors.shortages).toEqual(expect.any(String));
    expect(shipmentQuery.sort).toHaveBeenCalledWith({ shippedAt: -1, _id: -1 });
    expect(shipmentQuery.limit).toHaveBeenCalledWith(3);
    expect(returnQuery.sort).toHaveBeenCalledWith({ requestedAt: -1, _id: -1 });
  });

  test('rejects a cursor replayed into another history list', async () => {
    const first = await (await GET(
      new NextRequest(`https://app.example/api/orders/${orderId}/operations?limit=2`),
      { params: Promise.resolve({ id: orderId }) },
    )).json();
    const replay = await GET(
      new NextRequest(`https://app.example/api/orders/${orderId}/operations?limit=2&returnsCursor=${first.nextCursors.shipments}`),
      { params: Promise.resolve({ id: orderId }) },
    );
    expect(replay.status).toBe(400);
  });

  test('rejects a malformed ObjectId tie-breaker in an otherwise bound cursor', async () => {
    const first = await (await GET(
      new NextRequest(`https://app.example/api/orders/${orderId}/operations?limit=2`),
      { params: Promise.resolve({ id: orderId }) },
    )).json();
    const payload = JSON.parse(Buffer.from(first.nextCursors.shipments, 'base64url').toString('utf8'));
    payload.id = 'not-object-id';
    const forged = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const response = await GET(
      new NextRequest(`https://app.example/api/orders/${orderId}/operations?limit=2&shipmentsCursor=${forged}`),
      { params: Promise.resolve({ id: orderId }) },
    );
    expect(response.status).toBe(400);
  });
});
