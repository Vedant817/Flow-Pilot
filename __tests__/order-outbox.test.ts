jest.mock('../models/Order', () => ({
  Order: { findOne: jest.fn() },
}));
jest.mock('../models/OutboxEvent', () => ({
  OutboxEvent: {
    findOneAndUpdate: jest.fn(),
    updateOne: jest.fn(),
  },
}));
jest.mock('../lib/analytics/rollup', () => ({
  applyOrderDeltaOnce: jest.fn(),
}));
jest.mock('../lib/ai/memory', () => ({
  ingestDocument: jest.fn(),
}));
jest.mock('../lib/promotions/signals', () => ({
  refreshCustomerSignalForEmail: jest.fn(),
}));

import { Order } from '../models/Order';
import { OutboxEvent } from '../models/OutboxEvent';
import { applyOrderDeltaOnce } from '../lib/analytics/rollup';
import { ingestDocument } from '../lib/ai/memory';
import { refreshCustomerSignalForEmail } from '../lib/promotions/signals';
import { drainOutbox, processNextOutboxEvent } from '../lib/orders/outbox';

const claim = OutboxEvent.findOneAndUpdate as jest.Mock;
const update = OutboxEvent.updateOne as jest.Mock;
const findOrder = Order.findOne as jest.Mock;
const rollup = applyOrderDeltaOnce as jest.Mock;
const memory = ingestDocument as jest.Mock;
const signal = refreshCustomerSignalForEmail as jest.Mock;

describe('durable order outbox', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    claim.mockResolvedValue({
      _id: 'event-1', type: 'order.created', orgId: 'org_a',
      aggregateId: 'order-1', attempts: 1,
    });
    update.mockResolvedValue({ modifiedCount: 1 });
    findOrder.mockReturnValue({
      lean: async () => ({
        _id: 'order-1', date: '2026-04-01', status: 'pending fulfillment',
        email: 'buyer@example.com',
        products: [{ name: 'Widget', quantity: 2 }],
      }),
    });
    rollup.mockResolvedValue(true);
    memory.mockResolvedValue(undefined);
    signal.mockResolvedValue(undefined);
  });

  const completionCall = () =>
    update.mock.calls.find(([, body]: any) => body?.$set?.status === 'completed');

  it('claims only tenant events and fences completion to the lease owner', async () => {
    expect(await processNextOutboxEvent('org_a')).toBe('processed');
    expect(claim.mock.calls[0][0]).toMatchObject({ orgId: 'org_a' });
    const owner = claim.mock.calls[0][1].$set.leaseOwner;
    expect(findOrder).toHaveBeenCalledWith({ _id: 'order-1', orgId: 'org_a' });
    expect(rollup).toHaveBeenCalledWith(
      'event-1', 'org_a', '2026-04-01', [{ name: 'Widget', quantity: 2 }], 1
    );
    const completion = completionCall();
    expect(completion[0]).toEqual({
      _id: 'event-1', orgId: 'org_a', leaseOwner: owner,
    });
    expect(completion[1].$set.status).toBe('completed');
    expect(memory.mock.calls[0][3]).not.toContain('buyer@example.com');
    // Every fenced write carries the lease owner.
    for (const [filter] of update.mock.calls) {
      expect(filter.leaseOwner).toBe(owner);
    }
  });

  it('reports lease_lost when the fenced completion does not match', async () => {
    let calls = 0;
    update.mockImplementation(async () => {
      calls += 1;
      // Renewals + outcome writes match; the completion write does not.
      return { modifiedCount: calls >= 7 ? 0 : 1 };
    });
    expect(await processNextOutboxEvent('org_a')).toBe('lease_lost');
    expect(await drainOutbox('org_a', 1)).toEqual(
      expect.objectContaining({ leaseLost: 1 }),
    );
  });

  it('completes degraded when the AI memory consumer fails after rollup', async () => {
    memory.mockRejectedValue(new Error('embedder down'));
    expect(await processNextOutboxEvent('org_a')).toBe('processed');
    expect(rollup).toHaveBeenCalledTimes(1);
    expect(signal).toHaveBeenCalledTimes(1);
    const completion = completionCall();
    expect(completion[1].$set.status).toBe('completed');
    expect(completion[1].$set.completedWithErrors).toEqual(['memory']);
    const memoryOutcome = update.mock.calls
      .map(([, body]: any) => body?.$set?.outcomes?.memory)
      .find(Boolean);
    expect(memoryOutcome).toMatchObject({ status: 'failed', error: 'embedder down' });
  });

  it('resumes only unfinished consumers when rollup already completed', async () => {
    claim.mockResolvedValue({
      _id: 'event-1', type: 'order.created', orgId: 'org_a',
      aggregateId: 'order-1', attempts: 2,
      outcomes: { rollup: { status: 'done', at: new Date() } },
    });
    expect(await processNextOutboxEvent('org_a')).toBe('processed');
    expect(rollup).not.toHaveBeenCalled();
    expect(signal).toHaveBeenCalledTimes(1);
    expect(memory).toHaveBeenCalledTimes(1);
  });

  it('persists retry state when a downstream consumer fails', async () => {
    rollup.mockRejectedValue(new Error('projection unavailable'));
    expect(await processNextOutboxEvent('org_a')).toBe('failed');
    const retry = update.mock.calls.find(([, body]: any) => body?.$set?.status === 'pending');
    expect(retry[1].$set).toMatchObject({
      status: 'pending', lastError: 'projection unavailable',
    });
    expect(signal).not.toHaveBeenCalled();
    expect(memory).not.toHaveBeenCalled();
  });

  it('retains exhausted events for operator recovery', async () => {
    claim.mockResolvedValue({
      _id: 'event-1', type: 'order.created', orgId: 'org_a',
      aggregateId: 'order-1', attempts: 10,
    });
    rollup.mockRejectedValue(new Error('projection unavailable'));
    expect(await processNextOutboxEvent('org_a')).toBe('failed');
    const terminal = update.mock.calls.find(([, body]: any) => body?.$set?.status === 'failed');
    expect(terminal[1].$set.status).toBe('failed');
  });

  it('does not execute consumers when no event can be claimed', async () => {
    claim.mockResolvedValue(null);
    expect(await drainOutbox('org_a')).toEqual({ processed: 0, failed: 0, leaseLost: 0 });
    expect(findOrder).not.toHaveBeenCalled();
  });
});
