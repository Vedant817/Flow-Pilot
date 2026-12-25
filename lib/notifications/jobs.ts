import { randomUUID } from 'crypto';
import type { Document } from 'mongodb';

export type NotificationTemplate = 'order_shipped' | 'order_delivered' | 'order_allocated';

export interface NotificationJobInput {
  orgId: string;
  orderId: string;
  recipient: string;
  template: NotificationTemplate;
  shipmentId?: string;
  trackingNumber?: string;
  trackingUrl?: string;
  /** Orders whose customer opted out never queue a job. */
  optedOut?: boolean;
  now?: Date;
  session?: unknown;
}

export interface NotificationSender {
  send(message: { to: string; subject: string; body: string }): Promise<void>;
}

interface NotificationsCollection {
  insertOne(doc: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
  findOne(filter: Record<string, unknown>): Promise<Document | null>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<Document | null>;
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>;
}

export interface NotificationsDb {
  collection(name: string): NotificationsCollection;
}

/** Webhook sender: POSTs the rendered message; no Gmail scope is widened. */
export class WebhookNotificationSender implements NotificationSender {
  constructor(
    private readonly url: string,
    private readonly secret: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}
  async send(message: { to: string; subject: string; body: string }): Promise<void> {
    const response = await this.fetchFn(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.secret}`,
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Notification delivery failed (${response.status})`);
  }
}

/** Offline sender used until a notification webhook is configured. */
export class RecordOnlyNotificationSender implements NotificationSender {
  async send(): Promise<void> {
    // Deliberately no external send: the job records that delivery would occur.
  }
}

export function resolveNotificationSender(fetchFn?: typeof fetch): NotificationSender {
  const url = process.env.NOTIFICATION_WEBHOOK_URL?.trim();
  const secret = process.env.NOTIFICATION_WEBHOOK_SECRET?.trim();
  if (url && secret) return new WebhookNotificationSender(url, secret, fetchFn);
  return new RecordOnlyNotificationSender();
}

export function renderNotification(
  template: NotificationTemplate,
  vars: { trackingNumber?: string; trackingUrl?: string },
): { subject: string; body: string } {
  const tracking = vars.trackingNumber ? `\nTracking number: ${vars.trackingNumber}` : '';
  const link = vars.trackingUrl ? `\nTrack your order: ${vars.trackingUrl}` : '';
  if (template === 'order_delivered') {
    return {
      subject: 'Your order was delivered',
      body: `Your order has been delivered.${tracking}${link}`,
    };
  }
  if (template === 'order_allocated') {
    return {
      subject: 'Your order is being prepared',
      body: `We have reserved stock for your order and are preparing it for dispatch.${tracking}${link}`,
    };
  }
  return {
    subject: 'Your order has shipped',
    body: `Your order is on its way.${tracking}${link}`,
  };
}

/**
 * Queue a notification exactly once per (order, template, shipment). Opted-out
 * or recipient-less orders queue nothing.
 */
export async function enqueueNotification(
  db: NotificationsDb,
  input: NotificationJobInput,
): Promise<{ queued: boolean; reason?: string }> {
  if (input.optedOut) return { queued: false, reason: 'opted_out' };
  const recipient = input.recipient.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)) {
    return { queued: false, reason: 'no_valid_recipient' };
  }
  const now = input.now ?? new Date();
  const jobId = `notif:${input.orgId}:${input.orderId}:${input.template}:${input.shipmentId ?? 'order'}`;
  try {
    await db.collection('notification_jobs').insertOne({
      _id: jobId,
      orgId: input.orgId,
      orderId: input.orderId,
      channel: 'email',
      template: input.template,
      recipient,
      shipmentId: input.shipmentId,
      trackingNumber: input.trackingNumber,
      trackingUrl: input.trackingUrl,
      status: 'pending',
      attempts: 0,
      availableAt: now,
      createdAt: now,
    }, input.session ? { session: input.session } : undefined);
    return { queued: true };
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 11000) {
      return { queued: false, reason: 'duplicate' };
    }
    throw error;
  }
}

const MAX_ATTEMPTS = 5;

function retryDelayMs(attempts: number): number {
  return Math.min(15 * 60_000, 5_000 * 2 ** Math.min(attempts, 8));
}

export async function processNotificationJobs(
  db: NotificationsDb,
  orgId: string,
  sender: NotificationSender,
  limit = 25,
  now = new Date(),
): Promise<{ sent: number; failed: number }> {
  const bounded = Math.max(1, Math.min(100, Math.floor(limit) || 25));
  let sent = 0;
  let failed = 0;
  const jobs = db.collection('notification_jobs');

  for (let index = 0; index < bounded; index++) {
    const leaseOwner = randomUUID();
    const job = await jobs.findOneAndUpdate(
      {
        orgId,
        status: { $in: ['pending', 'processing'] },
        availableAt: { $lte: now },
        $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lte: now } }],
      },
      {
        $set: { status: 'processing', leaseOwner, lockedUntil: new Date(now.getTime() + 60_000) },
        $inc: { attempts: 1 },
      },
      { returnDocument: 'after', sort: { createdAt: 1 } },
    );
    if (!job) break;

    try {
      const rendered = renderNotification(job.template as NotificationTemplate, {
        trackingNumber: job.trackingNumber ? String(job.trackingNumber) : undefined,
        trackingUrl: job.trackingUrl ? String(job.trackingUrl) : undefined,
      });
      await sender.send({ to: String(job.recipient), subject: rendered.subject, body: rendered.body });
      await jobs.updateOne(
        { _id: job._id, orgId, leaseOwner },
        {
          $set: { status: 'sent', sentAt: new Date() },
          $unset: { leaseOwner: '', lockedUntil: '', lastError: '' },
        },
      );
      sent += 1;
    } catch (error) {
      const attempts = Number(job.attempts ?? 1);
      const terminal = attempts >= MAX_ATTEMPTS;
      await jobs.updateOne(
        { _id: job._id, orgId, leaseOwner },
        {
          $set: {
            status: terminal ? 'failed' : 'pending',
            availableAt: new Date(Date.now() + retryDelayMs(attempts)),
            lastError: String(error instanceof Error ? error.message : error).slice(0, 500),
          },
          $unset: { leaseOwner: '', lockedUntil: '' },
        },
      );
      failed += 1;
    }
  }
  return { sent, failed };
}
