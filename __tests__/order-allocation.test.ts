/** @jest-environment node */
jest.mock('mongoose', () => ({
  __esModule: true,
  default: { isValidObjectId: () => true, startSession: jest.fn(), connection: { db: { collection: jest.fn() } } },
}));
jest.mock('../lib/mongodb', () => ({ __esModule: true, default: jest.fn(async () => ({})) }));
jest.mock('../models/Order', () => ({ Order: { findOne: jest.fn(), updateOne: jest.fn() } }));
jest.mock('../models/OrderEvent', () => ({ OrderEvent: { create: jest.fn(async () => [{}]) } }));
jest.mock('../models/Shipment', () => ({ Shipment: {} }));
jest.mock('../models/ReturnAuthorization', () => ({ ReturnAuthorization: {} }));
jest.mock('../models/Inventory', () => ({ Inventory: { findOne: jest.fn() } }));
jest.mock('../lib/inventory/commands', () => ({ executeStockCommand: jest.fn(async () => ({ dedup: false })) }));

import mongoose from 'mongoose';
import { Order } from '../models/Order';
import { OrderEvent } from '../models/OrderEvent';
import { Inventory } from '../models/Inventory';
import { executeStockCommand } from '../lib/inventory/commands';
import { allocateOrder, cancelUnfulfilled } from '../lib/orders/operations';
import { planAllocation } from '../lib/orders/fulfillment';

const actor = { orgId: 'org_a', userId: 'warehouse-a', role: 'warehouse' as const };
const PID = '507f1f77bcf86cd799439011';
const session = { withTransaction: jest.fn(async (cb: any) => cb()), endSession: jest.fn(async () => undefined) };

let reservationRows: any[] = [];
let shortageUpdates: any[] = [];
let reservationUpdates: any[] = [];
let requestStore: Record<string, any> = {};

function matchesRow(row: any, filter: any): boolean {
  return Object.entries(filter).every(([k, v]) => String(row[k]) === String(v));
}

function collectionFor(name: string) {
  if (name === 'inventory_reservations') {
    return {
      find: () => ({ toArray: async () => reservationRows }),
      findOne: async () => reservationRows[0] ?? null,
      updateOne: async (filter: any, update: any) => {
        reservationUpdates.push({ filter, update });
        const row = reservationRows.find((r) => matchesRow(r, filter));
        if (row && update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] ?? 0) + (v as number);
        }
        if (row && update.$set) Object.assign(row, update.$set);
        return { modifiedCount: row ? 1 : 0 };
      },
    };
  }
  if (name === 'allocation_shortages') {
    return { updateOne: async (filter: any, update: any) => { shortageUpdates.push({ filter, update }); return { acknowledged: true }; } };
  }
  if (name === 'allocation_requests' || name === 'partial_cancellations') {
    return {
      findOne: async (filter: any) => requestStore[`${name}:${filter.requestKey}`] ?? null,
      insertOne: async (doc: any) => { requestStore[`${name}:${doc.requestKey}`] = doc; return { insertedId: 'req-1' }; },
    };
  }
  return { findOne: async () => null, insertOne: async () => ({ insertedId: 'x' }) };
}

function setOrder(products: any[], status = 'pending fulfillment') {
  const order = { _id: 'order-a', status, get: () => 0, products, appliedCoupon: undefined };
  (Order.findOne as jest.Mock).mockReturnValue({ session: async () => order });
  return order;
}

beforeEach(() => {
  jest.clearAllMocks();
  reservationRows = [];
  shortageUpdates = [];
  reservationUpdates = [];
  requestStore = {};
  (mongoose.startSession as jest.Mock).mockResolvedValue(session);
  (mongoose.connection.db!.collection as jest.Mock).mockImplementation(collectionFor);
  (Order.updateOne as jest.Mock).mockResolvedValue({ modifiedCount: 1 });
  (executeStockCommand as jest.Mock).mockResolvedValue({ dedup: false });
  (Inventory.findOne as jest.Mock).mockReturnValue({
    session: async () => ({ quantity: 4, reservedQuantity: 1, quarantinedQuantity: 0 }),
  });
});

describe('planAllocation', () => {
  test('allocates the minimum of remaining and available, shorts the rest', () => {
    expect(planAllocation({ ordered: 10, reserved: 2, fulfilled: 1, canceled: 1, available: 3 }))
      .toEqual({ allocate: 3, shortage: 3, remaining: 6 });
    expect(planAllocation({ ordered: 10, reserved: 0, fulfilled: 0, canceled: 10, available: 5 }))
      .toEqual({ allocate: 0, shortage: 0, remaining: 0 });
  });
});

test('automatic allocation reserves available stock and records shortages', async () => {
  setOrder([{ productId: PID, quantity: 10 }, { name: 'Legacy line', quantity: 3 }]);
  reservationRows = [{ orgId: 'org_a', orderId: 'order-a', productId: PID, reservedUnits: 2, fulfilledUnits: 1, returnedUnits: 0, canceledUnits: 0 }];

  const result = await allocateOrder(actor, 'order-a', { key: 'alloc:12345678', reason: 'Morning allocation' });

  // available 3 (4 on hand − 1 reserved), remaining 7 → reserve 3, short 4.
  expect(executeStockCommand).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'reserve', units: 3, productId: PID }),
    session,
  );
  expect((result as any).lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ productId: PID, allocated: 3, shortage: 4 }),
    expect.objectContaining({ productId: null, allocated: 0, shortage: 3, reason: 'unmapped_product' }),
  ]));
  const reasons = shortageUpdates.map((u) => u.update.$set.reason);
  expect(reasons).toEqual(expect.arrayContaining(['insufficient_available_stock', 'unmapped_product']));
  expect(OrderEvent.create).toHaveBeenCalledWith(
    [expect.objectContaining({ type: 'allocation.completed' })],
    { session },
  );
});

test('allocation is idempotent per request key', async () => {
  setOrder([{ productId: PID, quantity: 2 }]);
  requestStore['allocation_requests:alloc:12345678'] = {
    requestHash: 'x',
    summary: { orderId: 'order-a', lines: [{ productId: PID, allocated: 2, shortage: 0 }], dedup: false },
  };
  // requestHash in store must match computed hash — instead reuse first-run path:
  delete requestStore['allocation_requests:alloc:12345678'];
  const first = await allocateOrder(actor, 'order-a', { key: 'alloc:12345678', reason: 'Morning allocation' });
  (executeStockCommand as jest.Mock).mockClear();
  const second = await allocateOrder(actor, 'order-a', { key: 'alloc:12345678', reason: 'Morning allocation' });
  expect(second.dedup ?? (second as any).dedup).toBe(true);
  expect((second as any).lines).toEqual((first as any).lines);
  expect(executeStockCommand).not.toHaveBeenCalled();
});

test('partial cancellation releases reservations and closes the obligation', async () => {
  setOrder([{ productId: PID, quantity: 10 }], 'partially fulfilled');
  reservationRows = [{ orgId: 'org_a', orderId: 'order-a', productId: PID, reservedUnits: 3, fulfilledUnits: 2, returnedUnits: 0, canceledUnits: 0 }];

  const result = await cancelUnfulfilled(actor, 'order-a', { reason: 'Customer reduced order', key: 'pcancel:12345678' });

  expect(executeStockCommand).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'release', units: 3, productId: PID }),
    session,
  );
  expect(reservationUpdates).toEqual([
    expect.objectContaining({ update: expect.objectContaining({ $inc: { canceledUnits: 8 } }) }),
  ]);
  expect((result as any).status).toBe('fulfilled');
  expect((result as any).canceled).toEqual([{ productId: PID, canceled: 8, released: 3 }]);
});

test('partial cancellation caps at the unfulfilled remainder', async () => {
  setOrder([{ productId: PID, quantity: 10 }], 'pending fulfillment');
  reservationRows = [{ orgId: 'org_a', orderId: 'order-a', productId: PID, reservedUnits: 0, fulfilledUnits: 0, returnedUnits: 0, canceledUnits: 4 }];

  const result = await cancelUnfulfilled(actor, 'order-a', {
    lines: [{ productId: PID, quantity: 100 }],
    reason: 'Customer reduced order',
    key: 'pcancel:87654321',
  });
  expect((result as any).canceled).toEqual([{ productId: PID, canceled: 6, released: 0 }]);
  expect((result as any).status).toBe('canceled');
});

test('cancelling when nothing unfulfilled remains is refused', async () => {
  setOrder([{ productId: PID, quantity: 2 }], 'pending fulfillment');
  reservationRows = [{ orgId: 'org_a', orderId: 'order-a', productId: PID, reservedUnits: 0, fulfilledUnits: 0, returnedUnits: 0, canceledUnits: 2 }];
  await expect(cancelUnfulfilled(actor, 'order-a', { reason: 'Reduce', key: 'pcancel:11111111' }))
    .rejects.toThrow('Nothing unfulfilled remains');
});
