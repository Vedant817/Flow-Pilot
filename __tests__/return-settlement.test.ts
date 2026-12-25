/** @jest-environment node */
jest.mock('mongoose', () => ({
  __esModule: true,
  default: { isValidObjectId: () => true, startSession: jest.fn(), connection: { db: { collection: jest.fn() } } },
}));
jest.mock('../lib/mongodb', () => ({ __esModule: true, default: jest.fn(async () => ({})) }));
jest.mock('../models/Order', () => ({ Order: { findOne: jest.fn(), updateOne: jest.fn() } }));
jest.mock('../models/OrderEvent', () => ({ OrderEvent: { create: jest.fn(async () => [{}]) } }));
jest.mock('../models/Shipment', () => ({ Shipment: {} }));
jest.mock('../models/ReturnAuthorization', () => ({ ReturnAuthorization: { findOne: jest.fn() } }));
jest.mock('../models/Inventory', () => ({ Inventory: { findOne: jest.fn(), updateOne: jest.fn() } }));
jest.mock('../lib/inventory/commands', () => ({ executeStockCommand: jest.fn(async () => ({ dedup: false })) }));

import mongoose from 'mongoose';
import { Order } from '../models/Order';
import { ReturnAuthorization } from '../models/ReturnAuthorization';
import { Inventory } from '../models/Inventory';
import { executeStockCommand } from '../lib/inventory/commands';
import { planStockMovement } from '../lib/inventory/ledger';
import { archiveSku, disposeQuarantine, receiveReturn, settleCreditMemo } from '../lib/orders/operations';
import { ManualSettlementAdapter } from '../lib/orders/settlement';

const PID = '507f1f77bcf86cd799439011';
const warehouse = { orgId: 'org_a', userId: 'wh-1', role: 'warehouse' as const };
const finance = { orgId: 'org_a', userId: 'fin-1', role: 'finance' as const };
const session = { withTransaction: jest.fn(async (cb: any) => cb()), endSession: jest.fn(async () => undefined) };

describe('quarantine ledger plans', () => {
  test('reserve excludes quarantined units', () => {
    expect(() => planStockMovement(
      { quantity: 10, reservedQuantity: 0, quarantinedQuantity: 8 }, 'reserve', 3,
    )).toThrow('Insufficient available stock');
    expect(planStockMovement(
      { quantity: 10, reservedQuantity: 0, quarantinedQuantity: 8 }, 'reserve', 2,
    ).reservedQuantity).toBe(2);
  });

  test('disposition kinds move quarantine balance correctly', () => {
    const balance = { quantity: 10, reservedQuantity: 1, quarantinedQuantity: 4 };
    expect(planStockMovement(balance, 'quarantine_release', 2)).toMatchObject({ quantity: 10, quarantinedQuantity: 2, quarantinedDelta: -2 });
    expect(planStockMovement(balance, 'quarantine_rework', 2)).toMatchObject({ quantity: 10, quarantinedQuantity: 2 });
    expect(planStockMovement(balance, 'quarantine_scrap', 2)).toMatchObject({ quantity: 8, quarantinedQuantity: 2, quantityDelta: -2 });
    expect(() => planStockMovement(balance, 'quarantine_scrap', 5)).toThrow('Insufficient quarantined');
    expect(planStockMovement(balance, 'return_damaged', 1)).toMatchObject({ quantity: 10, quarantinedQuantity: 5, quarantinedDelta: 1 });
  });
});

describe('quarantine disposition authority', () => {
  beforeEach(() => jest.clearAllMocks());

  test('warehouse alone cannot dispose; inspection authority is required', async () => {
    await expect(disposeQuarantine(warehouse, PID, { disposition: 'scrap', units: 1, reason: 'Crushed cartons', key: 'dispose:12345678' }))
      .rejects.toThrow('not authorized');
    expect(executeStockCommand).not.toHaveBeenCalled();
  });

  test('returns approver scraps through the stock ledger', async () => {
    await disposeQuarantine(finance, PID, { disposition: 'scrap', units: 2, reason: 'Crushed cartons', key: 'dispose:12345678' });
    expect(executeStockCommand).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'quarantine_scrap', units: 2, productId: PID, orgId: 'org_a',
    }));
  });
});

describe('credit memo fee/tax/cap and settlement', () => {
  const inserted: any[] = [];
  let creditDoc: any;

  function setupReceive(priorCredits: any[] = []) {
    (mongoose.startSession as jest.Mock).mockResolvedValue(session);
    (Order.findOne as jest.Mock).mockReturnValue({
      session: async () => ({
        _id: 'order-a', status: 'fulfilled', get: () => 0,
        products: [{ productId: PID, quantity: 2, lineValueMinor: 10000 }],
        pricing: { finalMinor: 10000, currency: 'INR', priceSource: 'inventory' },
      }),
    });
    (Order.updateOne as jest.Mock).mockResolvedValue({ modifiedCount: 1 });
    (ReturnAuthorization.findOne as jest.Mock).mockReturnValue({
      session: async () => ({
        status: 'authorized',
        lines: [{ productId: PID, quantity: 2, received: 0 }],
        save: jest.fn(),
      }),
    });
    (mongoose.connection.db!.collection as jest.Mock).mockImplementation((name: string) => {
      if (name === 'inventory_reservations') {
        return { findOne: async () => ({ fulfilledUnits: 2, returnedUnits: 0, reservedUnits: 0, canceledUnits: 0 }) };
      }
      if (name === 'financial_credits') {
        return {
          findOne: async () => null,
          find: () => ({ toArray: async () => priorCredits }),
          insertOne: async (doc: any) => { inserted.push(doc); return { insertedId: 'credit-1' }; },
          updateOne: async () => ({ modifiedCount: 1 }),
        };
      }
      return { findOne: async () => null, insertOne: async () => ({}) };
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    inserted.length = 0;
    creditDoc = {
      _id: 'credit-1', orgId: 'org_a', orderId: 'order-a', amountMinor: 5310, currency: 'INR',
      settlement: { status: 'pending', attempts: 0, requestKeys: [], updatedAt: new Date() },
    };
  });

  test('restocking fee and tax produce an exact capped net credit', async () => {
    setupReceive();
    const result = await receiveReturn(warehouse, 'order-a', '507f1f77bcf86cd799439022', {
      lines: [{ productId: PID, quantity: 1, disposition: 'restock' }],
      note: 'Customer changed mind', key: 'receive:12345678', restockingFeeBps: 1000, taxBps: 1800,
    });
    // gross 5000 − fee 500 + tax 810 (18% of 4500) = 5310; memo starts pending settlement.
    expect(result.credit).toMatchObject({
      grossMinor: 5000, restockingFeeMinor: 500, taxMinor: 810, amountMinor: 5310, settlement: { status: 'pending' },
    });
  });

  test('cumulative credits cannot exceed discounted booked value', async () => {
    setupReceive([{ amountMinor: 9000 }]);
    await expect(receiveReturn(warehouse, 'order-a', '507f1f77bcf86cd799439022', {
      lines: [{ productId: PID, quantity: 1, disposition: 'restock' }],
      note: 'Customer changed mind', key: 'receive:12345678',
    })).rejects.toThrow('exceed the discounted booked value');
  });

  test('settlement records provider failure then confirms on a new key', async () => {
    (mongoose.connection.db!.collection as jest.Mock).mockImplementation(() => ({
      findOne: async () => creditDoc,
      updateOne: async (_f: any, u: any) => { Object.assign(creditDoc, u.$set); return { modifiedCount: 1 }; },
    }));
    const failing = {
      name: 'fake',
      settle: async () => { throw new Error('provider timeout'); },
    };
    const failed = await settleCreditMemo(finance, 'order-a', { creditId: 'credit-1', key: 'settle:11111111' }, failing as never);
    expect(failed.settlement).toMatchObject({ status: 'failed', attempts: 1 });
    expect(failed.settlement.lastError).toContain('provider timeout');

    const confirmed = await settleCreditMemo(
      finance, 'order-a', { creditId: 'credit-1', key: 'settle:22222222', reference: 'UTR123' },
      new ManualSettlementAdapter(),
    );
    expect(confirmed.settlement).toMatchObject({ status: 'confirmed', attempts: 2, reference: 'UTR123' });

    await expect(settleCreditMemo(
      finance, 'order-a', { creditId: 'credit-1', key: 'settle:33333333' }, new ManualSettlementAdapter(),
    )).rejects.toThrow('already settled');
  });
});

describe('SKU archival', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (mongoose.startSession as jest.Mock).mockResolvedValue(session);
    (Inventory.updateOne as jest.Mock).mockResolvedValue({ modifiedCount: 1 });
    (mongoose.connection.db!.collection as jest.Mock).mockImplementation((name: string) => ({
      findOne: async () => null,
      insertOne: async () => ({ insertedId: 'req-1' }),
      countDocuments: async () => 0,
    }));
  });

  test('archives a clean SKU with a fenced update', async () => {
    (Inventory.findOne as jest.Mock).mockReturnValue({
      session: async () => ({ _id: PID, archived: false, reservedQuantity: 0, quarantinedQuantity: 0, __v: 4 }),
    });
    const result = await archiveSku(warehouse, PID, { reason: 'Discontinued line', key: 'archive:12345678' });
    expect(result.archived).toBe(true);
    expect(Inventory.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: PID, orgId: 'org_a' }),
      expect.objectContaining({ $set: expect.objectContaining({ archived: true }) }),
      { session },
    );
  });

  test('refuses archival while quarantined or reserved stock remains', async () => {
    (Inventory.findOne as jest.Mock).mockReturnValue({
      session: async () => ({ _id: PID, archived: false, reservedQuantity: 0, quarantinedQuantity: 3, __v: 4 }),
    });
    await expect(archiveSku(warehouse, PID, { reason: 'Discontinued', key: 'archive:12345678' }))
      .rejects.toThrow('Dispose quarantined stock');
    expect(Inventory.updateOne).not.toHaveBeenCalled();
  });
});
