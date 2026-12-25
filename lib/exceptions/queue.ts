import type { AppRole } from '@/lib/authorization';
import { businessDateTime } from '@/lib/orders/time';
import type { ExceptionQueue, ExceptionSeverity } from '@/models/Exception';

export class ExceptionAccessError extends Error {
  constructor(message: string, public readonly status = 403) {
    super(message);
    this.name = 'ExceptionAccessError';
  }
}

export interface ExceptionCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  find(filter: Record<string, unknown>): {
    sort(spec: Record<string, number>): { limit(n: number): { toArray(): Promise<Array<Record<string, unknown>>> } };
    limit(n: number): { toArray(): Promise<Array<Record<string, unknown>>> };
    toArray(): Promise<Array<Record<string, unknown>>>;
  };
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean },
  ): Promise<unknown>;
  countDocuments(filter: Record<string, unknown>): Promise<number>;
}

export interface ExceptionsDb {
  collection(name: string): ExceptionCollection;
}

const QUEUES_BY_ROLE: Record<AppRole, ExceptionQueue[]> = {
  admin: ['warehouse', 'inventory', 'finance', 'admin'],
  warehouse: ['warehouse'],
  operator: ['warehouse'],
  inventory: ['inventory'],
  finance: ['finance'],
  commercial: ['finance'],
  viewer: [],
};

export function queuesForRole(role: string): ExceptionQueue[] {
  return QUEUES_BY_ROLE[role as AppRole] ?? [];
}

const SEVERITY_RANK: Record<ExceptionSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function dateValue(value: unknown, fallback: Date): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') return new Date(value);
  return fallback;
}

interface DerivedException {
  queue: ExceptionQueue;
  kind: string;
  title: string;
  severity: ExceptionSeverity;
  dedupeKey: string;
  sourceType: string;
  sourceId: string;
  sourcePath: string;
  nextAction: string;
  ageBaseAt: Date;
  complete: boolean;
}

function orderDateKey(order: Record<string, unknown>): string | null {
  const requested = order.requestedDeliveryDate;
  if (typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested)) return requested;
  if (typeof order.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(order.date)) return order.date;
  const placed = order.placedAt ?? order.orderedAt ?? order.createdAt;
  if (placed instanceof Date || typeof placed === 'string' || typeof placed === 'number') {
    return businessDateTime(new Date(placed)).date;
  }
  return null;
}

/**
 * Derive actionable exceptions from operational sources. Every scan is
 * bounded; kinds whose scan hits its cap are marked incomplete so the
 * auto-resolver never closes items it merely failed to see.
 */
export interface DeriveResult {
  items: DerivedException[];
  /** Kinds whose bounded scan completed — safe to auto-resolve absentees. */
  completeKinds: Set<string>;
}

export async function deriveExceptions(
  db: ExceptionsDb,
  orgId: string,
  now: Date,
): Promise<DeriveResult> {
  const out: DerivedException[] = [];
  const completeKinds = new Set<string>();
  const markComplete = (kind: string, count: number, cap: number) => {
    if (count < cap) completeKinds.add(kind);
  };
  const today = businessDateTime(now).date;

  const shortages = await db.collection('allocation_shortages')
    .find({ orgId }).sort({ updatedAt: -1 }).limit(100).toArray();
  markComplete('shortage', shortages.length, 100);
  for (const s of shortages) {
    const shortUnits = Number(s.shortUnits ?? 0);
    out.push({
      queue: 'inventory',
      kind: 'shortage',
      title: `Short ${shortUnits} units awaiting stock`,
      severity: shortUnits >= 50 ? 'high' : 'medium',
      dedupeKey: `shortage:${s.orderId}:${s.productId ?? 'unmapped'}:${s.requestKey ?? ''}`,
      sourceType: 'allocation_shortage',
      sourceId: String(s._id),
      sourcePath: `/orders/${s.orderId}/operations`,
      nextAction: s.reason === 'unmapped_product' ? 'Map the product in the catalog, then allocate' : 'Allocate when stock arrives or cancel the remainder',
      ageBaseAt: dateValue(s.updatedAt ?? s.createdAt, now),
      complete: shortages.length < 100,
    });
  }

  const approvals = await db.collection('promotion_schemes')
    .find({ orgId, status: 'pending_approval' }).sort({ updatedAt: 1 }).limit(50).toArray();
  markComplete('pending_approval', approvals.length, 50);
  for (const scheme of approvals) {
    out.push({
      queue: 'finance',
      kind: 'pending_approval',
      title: `Scheme ${scheme.code ?? scheme._id} awaits approval`,
      severity: 'medium',
      dedupeKey: `approval:${scheme._id}`,
      sourceType: 'promotion_scheme',
      sourceId: String(scheme._id),
      sourcePath: '/promotions',
      nextAction: 'Approve or reject with a reason (two-person rule)',
      ageBaseAt: dateValue(scheme.updatedAt ?? scheme.createdAt, now),
      complete: approvals.length < 50,
    });
  }

  const lateOrders = await db.collection('orders')
    .find({ orgId, status: { $in: ['pending fulfillment', 'partially fulfilled'] } })
    .sort({ date: 1 }).limit(200).toArray();
  markComplete('late_delivery', lateOrders.length, 200);
  for (const order of lateOrders) {
    const due = orderDateKey(order);
    if (!due || due >= today) continue;
    out.push({
      queue: 'warehouse',
      kind: 'late_delivery',
      title: `Order due ${due} is not fulfilled`,
      severity: 'high',
      dedupeKey: `late:${order._id}:${due}`,
      sourceType: 'order',
      sourceId: String(order._id),
      sourcePath: `/orders/${order._id}/operations`,
      nextAction: 'Dispatch, allocate remaining stock, or contact the customer',
      ageBaseAt: new Date(`${due}T00:00:00+05:30`),
      complete: lateOrders.length < 200,
    });
  }

  const unmapped = await db.collection('orders')
    .find({ orgId, status: { $in: ['pending fulfillment', 'partially fulfilled'] } })
    .sort({ createdAt: 1 }).limit(50).toArray();
  markComplete('missing_sku_evidence', unmapped.length, 50);
  for (const order of unmapped) {
    const products = (Array.isArray(order.products) ? order.products : []) as Array<Record<string, unknown>>;
    const missing = products.filter((p) => !p.productId).length;
    if (!missing) continue;
    out.push({
      queue: 'inventory',
      kind: 'missing_sku_evidence',
      title: `Order has ${missing} line(s) without a catalog product`,
      severity: 'high',
      dedupeKey: `unmapped:${order._id}`,
      sourceType: 'order',
      sourceId: String(order._id),
      sourcePath: `/orders/${order._id}/operations`,
      nextAction: 'Map lines to catalog SKUs before allocation',
      ageBaseAt: dateValue(order.createdAt, now),
      complete: unmapped.length < 50,
    });
  }

  const unpriced = await db.collection('inventory')
    .find({ orgId, price: { $lte: 0 } }).sort({ name: 1 }).limit(50).toArray();
  markComplete('unpriced_sku', unpriced.length, 50);
  for (const item of unpriced) {
    out.push({
      queue: 'inventory',
      kind: 'unpriced_sku',
      title: `${item.name ?? item._id} has no selling price`,
      severity: 'low',
      dedupeKey: `unpriced:${item._id}`,
      sourceType: 'inventory',
      sourceId: String(item._id),
      sourcePath: '/inventory',
      nextAction: 'Set an approved price or archive the SKU',
      ageBaseAt: dateValue(item.createdAt, now),
      complete: unpriced.length < 50,
    });
  }

  const stalledSince = new Date(now.getTime() - 15 * 60_000);
  const issueJobs = await db.collection('scheme_issue_jobs')
    .find({ orgId, status: 'running', startedAt: { $lte: stalledSince } }).sort({ startedAt: 1 }).limit(20).toArray();
  markComplete('stalled_issue_job', issueJobs.length, 20);
  for (const job of issueJobs) {
    out.push({
      queue: 'admin',
      kind: 'stalled_issue_job',
      title: 'Coupon issuance job appears stalled',
      severity: 'high',
      dedupeKey: `issue-job:${job._id}`,
      sourceType: 'scheme_issue_job',
      sourceId: String(job._id),
      sourcePath: '/promotions',
      nextAction: 'Resume or cancel the issuance job',
      ageBaseAt: dateValue(job.startedAt, now),
      complete: issueJobs.length < 20,
    });
  }

  const failedOutbox = await db.collection('outbox_events')
    .find({ orgId, status: 'failed' }).sort({ updatedAt: -1 }).limit(20).toArray();
  markComplete('failed_outbox_event', failedOutbox.length, 20);
  for (const event of failedOutbox) {
    out.push({
      queue: 'admin',
      kind: 'failed_outbox_event',
      title: `Outbox event exhausted retries (${event.type})`,
      severity: 'high',
      dedupeKey: `outbox:${event._id}`,
      sourceType: 'outbox_event',
      sourceId: String(event._id),
      sourcePath: '/admin/outbox',
      nextAction: 'Retry from the outbox queue after fixing the cause',
      ageBaseAt: dateValue(event.updatedAt ?? event.createdAt, now),
      complete: failedOutbox.length < 20,
    });
  }

  const shopBroken = await db.collection('shop_connections')
    .find({ orgId, status: 'error' }).limit(10).toArray();
  markComplete('integration_conflict', shopBroken.length, 10);
  for (const conn of shopBroken) {
    out.push({
      queue: 'admin',
      kind: 'integration_conflict',
      title: `Shopify connection error for ${conn.shopDomain ?? 'shop'}`,
      severity: 'high',
      dedupeKey: `shop:${conn.shopDomain}`,
      sourceType: 'shop_connection',
      sourceId: String(conn._id),
      sourcePath: '/connect',
      nextAction: 'Reconnect the shop or review the sync error',
      ageBaseAt: dateValue(conn.updatedAt ?? conn.lastSyncAt, now),
      complete: true,
    });
  }

  return { items: out, completeKinds };
}

/**
 * Persist derived exceptions (idempotent upsert by dedupe key) and
 * auto-resolve open items whose derived source has cleared — only for
 * kinds whose scan completed under its bound.
 */
export async function syncExceptions(
  db: ExceptionsDb,
  orgId: string,
  now = new Date(),
): Promise<{ derived: number; autoResolved: number }> {
  const { items: derived, completeKinds } = await deriveExceptions(db, orgId, now);
  const col = db.collection('exceptions');
  const seen = new Set<string>();

  for (const item of derived) {
    seen.add(item.dedupeKey);
    const existing = await col.findOne({ orgId, dedupeKey: item.dedupeKey });
    if (existing) {
      await col.updateOne(
        { orgId, dedupeKey: item.dedupeKey },
        {
          $set: {
            title: item.title,
            severity: item.severity,
            nextAction: item.nextAction,
            sourcePath: item.sourcePath,
            updatedAt: now,
          },
        },
      );
    } else {
      await col.updateOne(
        { orgId, dedupeKey: item.dedupeKey },
        {
          $setOnInsert: {
            orgId,
            queue: item.queue,
            kind: item.kind,
            title: item.title,
            severity: item.severity,
            dedupeKey: item.dedupeKey,
            sourceType: item.sourceType,
            sourceId: item.sourceId,
            sourcePath: item.sourcePath,
            nextAction: item.nextAction,
            status: 'open',
            ageBaseAt: item.ageBaseAt,
            resolutions: [],
            createdAt: now,
          },
          $set: { updatedAt: now },
        },
        { upsert: true },
      );
    }
  }

  const open = await col.find({ orgId, status: { $in: ['open', 'acknowledged'] } }).limit(500).toArray();
  let autoResolved = 0;
  for (const record of open) {
    if (seen.has(String(record.dedupeKey))) continue;
    if (!completeKinds.has(String(record.kind))) continue;
    await col.updateOne(
      { orgId, dedupeKey: record.dedupeKey },
      {
        $set: {
          status: 'resolved',
          updatedAt: now,
          resolutions: [
            ...(Array.isArray(record.resolutions) ? (record.resolutions as unknown[]) : []),
            { byUserId: 'system', action: 'auto_resolved', note: 'Source condition cleared', at: now },
          ],
        },
      },
    );
    autoResolved += 1;
  }
  return { derived: derived.length, autoResolved };
}

export interface ExceptionView {
  id: string;
  dedupeKey: string;
  queue: ExceptionQueue;
  kind: string;
  title: string;
  severity: ExceptionSeverity;
  status: string;
  ownerUserId: string | null;
  sourcePath: string;
  nextAction: string;
  ageMs: number;
  resolutions: Array<{ byUserId: string; action: string; note?: string; at: Date }>;
}

export async function listExceptions(
  db: ExceptionsDb,
  orgId: string,
  role: string,
  options?: { queue?: ExceptionQueue; now?: Date },
): Promise<{ queues: ExceptionQueue[]; items: ExceptionView[] }> {
  const queues = queuesForRole(role);
  if (queues.length === 0) {
    throw new ExceptionAccessError('No exception queue is available for this role');
  }
  const now = options?.now ?? new Date();
  await syncExceptions(db, orgId, now);

  const filter: Record<string, unknown> = {
    orgId,
    status: { $in: ['open', 'acknowledged'] },
    queue: options?.queue && queues.includes(options.queue) ? options.queue : { $in: queues },
  };
  const rows = await db.collection('exceptions')
    .find(filter).sort({ ageBaseAt: 1 }).limit(200).toArray();
  const items = rows
    .map((row) => ({
      id: String(row._id),
      dedupeKey: String(row.dedupeKey),
      queue: row.queue as ExceptionQueue,
      kind: String(row.kind),
      title: String(row.title),
      severity: row.severity as ExceptionSeverity,
      status: String(row.status),
      ownerUserId: typeof row.ownerUserId === 'string' ? row.ownerUserId : null,
      sourcePath: String(row.sourcePath),
      nextAction: String(row.nextAction),
      ageMs: Math.max(0, now.getTime() - dateValue(row.ageBaseAt, now).getTime()),
      resolutions: Array.isArray(row.resolutions) ? (row.resolutions as unknown as ExceptionView['resolutions']) : [],
    }))
    .sort((a, b) =>
      (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) || (b.ageMs - a.ageMs));
  return { queues, items };
}

export async function actOnException(
  db: ExceptionsDb,
  orgId: string,
  actor: { userId: string; role: string },
  input: { dedupeKey: string; action: 'acknowledge' | 'resolve' | 'dismiss'; note?: string },
): Promise<{ status: string }> {
  const record = await db.collection('exceptions').findOne({ orgId, dedupeKey: input.dedupeKey });
  if (!record) throw new ExceptionAccessError('Exception not found', 404);
  if (!queuesForRole(actor.role).includes(record.queue as ExceptionQueue)) {
    throw new ExceptionAccessError('This queue is not available for your role', 403);
  }
  if (record.status === 'resolved' || record.status === 'dismissed') {
    throw new ExceptionAccessError('Exception is already closed', 409);
  }
  if (input.action === 'resolve' && !input.note?.trim()) {
    throw new ExceptionAccessError('A resolution note is required', 400);
  }
  const nextStatus = input.action === 'acknowledge' ? 'acknowledged' : input.action === 'resolve' ? 'resolved' : 'dismissed';
  const now = new Date();
  await db.collection('exceptions').updateOne(
    { orgId, dedupeKey: input.dedupeKey },
    {
      $set: {
        status: nextStatus,
        updatedAt: now,
        ...(input.action === 'acknowledge'
          ? { ownerUserId: actor.userId, ownerRole: actor.role }
          : {}),
        resolutions: [
          ...(Array.isArray(record.resolutions) ? (record.resolutions as unknown[]) : []),
          { byUserId: actor.userId, action: input.action, note: input.note?.slice(0, 500), at: now },
        ],
      },
    },
  );
  return { status: nextStatus };
}
