import { randomUUID } from 'crypto';
import { Order } from '@/models/Order';
import { OutboxEvent } from '@/models/OutboxEvent';
import { applyOrderDeltaOnce } from '@/lib/analytics/rollup';
import { ingestDocument } from '@/lib/ai/memory';
import { refreshCustomerSignalForEmail } from '@/lib/promotions/signals';
import { logEvent, withSpan } from '@/lib/observability/telemetry';

const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 10;

type ConsumerName = 'rollup' | 'signals' | 'memory';
type Outcomes = Partial<Record<ConsumerName, { status: 'done' | 'failed'; at: Date; error?: string }>>;

export type OutboxProcessResult = 'processed' | 'failed' | 'lease_lost' | 'empty';

function retryDelayMs(attempts: number): number {
  return Math.min(15 * 60_000, 1_000 * 2 ** Math.min(attempts, 9));
}

class LeaseLostError extends Error {
  constructor() {
    super('Outbox lease lost during processing');
    this.name = 'LeaseLostError';
  }
}

async function assertLease(
  eventId: string,
  orgId: string,
  leaseOwner: string,
): Promise<void> {
  const renewed = await OutboxEvent.updateOne(
    { _id: eventId, orgId, leaseOwner },
    { $set: { lockedUntil: new Date(Date.now() + LEASE_MS) } },
  );
  if ((renewed as { modifiedCount?: number }).modifiedCount !== 1) {
    throw new LeaseLostError();
  }
}

async function recordOutcome(
  eventId: string,
  orgId: string,
  leaseOwner: string,
  outcomes: Outcomes,
  consumer: ConsumerName,
  outcome: { status: 'done' | 'failed'; error?: string },
): Promise<Outcomes> {
  const next: Outcomes = {
    ...outcomes,
    [consumer]: {
      status: outcome.status,
      at: new Date(),
      ...(outcome.error ? { error: outcome.error.slice(0, 500) } : {}),
    },
  };
  const updated = await OutboxEvent.updateOne(
    { _id: eventId, orgId, leaseOwner },
    { $set: { outcomes: next } },
  );
  if ((updated as { modifiedCount?: number }).modifiedCount !== 1) {
    throw new LeaseLostError();
  }
  return next;
}

async function processOrderCreated(
  eventId: string,
  orgId: string,
  aggregateId: string,
  leaseOwner: string,
  initialOutcomes: Outcomes,
): Promise<{ outcomes: Outcomes; degraded: string[] }> {
  let outcomes = { ...initialOutcomes };
  const degraded: string[] = [];

  if (outcomes.rollup?.status !== 'done') {
    await assertLease(eventId, orgId, leaseOwner);
    const order = await Order.findOne({ _id: aggregateId, orgId }).lean();
    if (!order) {
      throw new Error('Outbox aggregate no longer exists');
    }
    await applyOrderDeltaOnce(eventId, orgId, order.date, order.products, 1);
    outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'rollup', { status: 'done' });

    if (outcomes.signals?.status !== 'done') {
      await assertLease(eventId, orgId, leaseOwner);
      try {
        await refreshCustomerSignalForEmail(
          order.emailNormalized ?? order.email.toLowerCase().trim(),
          orgId,
        );
        outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'signals', { status: 'done' });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'signals failed';
        outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'signals', { status: 'failed', error: message });
        degraded.push('signals');
      }
    }

    if (outcomes.memory?.status !== 'done') {
      await assertLease(eventId, orgId, leaseOwner);
      try {
        await ingestDocument(
          'order',
          String(order._id),
          `Order ${order._id}`,
          `Order ${order._id} contains ${order.products
            .map((product) => `${product.quantity}x ${product.name}`)
            .join(', ')} on ${order.date}. Status ${order.status}.`,
          { orgId },
        );
        outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'memory', { status: 'done' });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'memory failed';
        outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'memory', { status: 'failed', error: message });
        degraded.push('memory');
      }
    }
    return { outcomes, degraded };
  }

  // Rollup already applied on a previous attempt: retry only the consumers
  // that have not completed, against the current order snapshot.
  const order = await Order.findOne({ _id: aggregateId, orgId }).lean();
  if (!order) {
    throw new Error('Outbox aggregate no longer exists');
  }
  if (outcomes.signals?.status !== 'done') {
    await assertLease(eventId, orgId, leaseOwner);
    try {
      await refreshCustomerSignalForEmail(
        order.emailNormalized ?? order.email.toLowerCase().trim(),
        orgId,
      );
      outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'signals', { status: 'done' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'signals failed';
      outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'signals', { status: 'failed', error: message });
      degraded.push('signals');
    }
  }
  if (outcomes.memory?.status !== 'done') {
    await assertLease(eventId, orgId, leaseOwner);
    try {
      await ingestDocument(
        'order',
        String(order._id),
        `Order ${order._id}`,
        `Order ${order._id} contains ${order.products
          .map((product) => `${product.quantity}x ${product.name}`)
          .join(', ')} on ${order.date}. Status ${order.status}.`,
        { orgId },
      );
      outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'memory', { status: 'done' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'memory failed';
      outcomes = await recordOutcome(eventId, orgId, leaseOwner, outcomes, 'memory', { status: 'failed', error: message });
      degraded.push('memory');
    }
  }
  return { outcomes, degraded };
}

export async function processNextOutboxEvent(
  orgId: string,
): Promise<OutboxProcessResult> {
  const now = new Date();
  const leaseOwner = randomUUID();
  const event = await OutboxEvent.findOneAndUpdate(
    {
      orgId,
      status: { $in: ['pending', 'processing'] },
      availableAt: { $lte: now },
      $or: [
        { lockedUntil: { $exists: false } },
        { lockedUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        status: 'processing',
        lockedUntil: new Date(now.getTime() + LEASE_MS),
        leaseOwner,
      },
      $inc: { attempts: 1 },
    },
    { new: true, sort: { createdAt: 1 } }
  );

  if (!event) return 'empty';

  try {
    let degraded: string[] = [];
    if (event.type === 'order.created') {
      const result = await processOrderCreated(
        String(event._id),
        event.orgId,
        event.aggregateId,
        leaseOwner,
        (event.outcomes ?? {}) as Outcomes,
      );
      degraded = result.degraded;
    } else if (event.type === 'order.canceled') {
      // Full-order cancellation reverses the created delta exactly once
      // (projection receipt keyed by this outbox event).
      const order = await Order.findOne({ _id: event.aggregateId, orgId }).lean();
      if (!order) {
        throw new Error('Outbox aggregate no longer exists');
      }
      await applyOrderDeltaOnce(String(event._id), event.orgId, order.date, order.products, -1);
    }
    const completed = await OutboxEvent.updateOne(
      { _id: event._id, orgId, leaseOwner },
      {
        $set: {
          status: 'completed',
          processedAt: new Date(),
          ...(degraded.length ? { completedWithErrors: degraded } : {}),
        },
        $unset: { lockedUntil: 1, leaseOwner: 1, lastError: 1 },
      }
    );
    if ((completed as { modifiedCount?: number }).modifiedCount !== 1) {
      // The fenced completion did not match: another worker owns this event.
      // Never report it as processed.
      return 'lease_lost';
    }
    return 'processed';
  } catch (error: unknown) {
    if (error instanceof LeaseLostError) return 'lease_lost';
    const terminal = event.attempts >= MAX_ATTEMPTS;
    const failed = await OutboxEvent.updateOne(
      { _id: event._id, orgId, leaseOwner },
      {
        $set: {
          status: terminal ? 'failed' : 'pending',
          availableAt: new Date(Date.now() + retryDelayMs(event.attempts)),
          lastError: String(
            error instanceof Error ? error.message : error
          ).slice(0, 500),
        },
        $unset: { lockedUntil: 1, leaseOwner: 1 },
      }
    );
    if ((failed as { modifiedCount?: number }).modifiedCount !== 1) {
      return 'lease_lost';
    }
    return 'failed';
  }
}

export async function drainOutbox(
  orgId: string,
  limit = 25
): Promise<{ processed: number; failed: number; leaseLost: number }> {
  const boundedLimit = Math.max(1, Math.min(100, limit));
  return withSpan('outbox.drain', { orgId, limit: boundedLimit }, async () => {
    let processed = 0;
    let failed = 0;
    let leaseLost = 0;

    for (let index = 0; index < boundedLimit; index += 1) {
      const result = await processNextOutboxEvent(orgId);
      if (result === 'empty') break;
      if (result === 'processed') processed += 1;
      else if (result === 'lease_lost') leaseLost += 1;
      else failed += 1;
    }
    if (failed > 0 || leaseLost > 0) {
      logEvent('warn', 'outbox.drain.degraded', { orgId, processed, failed, leaseLost });
    }
    return { processed, failed, leaseLost };
  });
}
