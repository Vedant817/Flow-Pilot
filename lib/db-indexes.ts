import type { Db } from 'mongodb';

/**
 * Declarative index strategy. Applied idempotently once per process on the
 * first DB connection — query patterns stay index-backed as data grows.
 *
 * orders:        date-desc sort (feed), email lookup (RFM/history),
 *                status+date (status filters), name prefix (search)
 * inventory:     name equality joins, category scans + nameKey normalized
 * feedback:      sentiment filters + recency
 * errors:        severity dashboards + time-window queries
 * rollup:        date / product+date (handled in lib/analytics/rollup.ts)
 * promotions:    schemes, coupons, customer_signals, audits, daily stats
 */
export async function ensureQueryIndexes(db: Db): Promise<void> {
  const ops: Promise<unknown>[] = [
    db.collection('orders').createIndex({ orgId: 1, orderedAt: -1, _id: -1 }),
    db.collection('orders').createIndex({ orgId: 1, email: 1, date: -1 }),
    db.collection('orders').createIndex({ orgId: 1, status: 1, orderedAt: -1 }),
    db.collection('orders').createIndex({ orgId: 1, name: 1 }),
    db.collection('orders').createIndex({ emailNormalized: 1, orderedAt: 1 }),
    db.collection('orders').createIndex({ orderedAt: -1 }, { sparse: true } as never),
    db.collection('orders').createIndex({ orgId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }),
    db.collection('orders').createIndex({ trackingTokenHash: 1 }, { unique: true, sparse: true } as never),
    db.collection('orders').createIndex({ 'appliedCoupon.schemeId': 1 }, { partialFilterExpression: { 'appliedCoupon.schemeId': { $exists: true } } as never }),
    db.collection('orders').createIndex({ orgId: 1, emailNormalized: 1, orderedAt: 1 }),
    db.collection('inventory').createIndex({ orgId: 1, name: 1 }),
    db.collection('inventory').createIndex({ orgId: 1, nameKey: 1 }, { collation: { locale: 'en', strength: 2 } as never }),
    db.collection('inventory').createIndex({ orgId: 1, category: 1 }),
    db.collection('feedback').createIndex({ orgId: 1, type: 1, createdAt: -1 }),
    db.collection('feedback').createIndex(
      { orgId: 1, sourceMessageId: 1 },
      { unique: true, partialFilterExpression: { sourceMessageId: { $type: 'string' } } }
    ),
    db.collection('errors').createIndex({ orgId: 1, timestamp: -1 }),
    db.collection('errors').createIndex({ orgId: 1, severity: 1, timestamp: -1 }),
    db.collection('errors').createIndex(
      { orgId: 1, sourceMessageId: 1 },
      { unique: true, partialFilterExpression: { sourceMessageId: { $type: 'string' } } }
    ),
    db.collection('conversations').createIndex({ orgId: 1, userId: 1, updatedAt: -1 }),
    // promotion_schemes
    db.collection('promotion_schemes').createIndex({ orgId: 1, code: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } as never }),
    db.collection('promotion_schemes').createIndex({ status: 1, 'limits.validFrom': 1, 'limits.validUntil': 1 }),
    db.collection('promotion_schemes').createIndex({ orgId: 1, status: 1 }),
    // coupons
    db.collection('coupons').createIndex({ code: 1 }, { unique: true }),
    db.collection('coupons').createIndex({ orgId: 1, emailNormalized: 1, status: 1, expiresAt: 1 }),
    db.collection('coupons').createIndex({ orgId: 1, schemeId: 1, status: 1 }),
    db.collection('coupons').createIndex({ orgId: 1, schemeId: 1, redeemedAt: -1 }),
    db.collection('coupons').createIndex({ orgId: 1, emailNormalized: 1, schemeId: 1 }, { unique: true, partialFilterExpression: { status: { $in: ['issued', 'redeemed', 'holdout'] } } as never }),
    db.collection('coupons').createIndex({ redeemedOrderId: 1 }, { sparse: true } as never),
    db.collection('coupons').createIndex({ expiresAt: 1 }),
    // customer_signals
    db.collection('customer_signals').createIndex({ orgId: 1, emailNormalized: 1 }, { unique: true }),
    db.collection('customer_signals').createIndex({ orgId: 1, updatedAt: -1 }),
    db.collection('customer_signals').createIndex({ medianInterval: 1 }, { partialFilterExpression: { isRegular: true } as never }),
    db.collection('customer_signals').createIndex({ recencyDays: 1 }, { partialFilterExpression: { isSlipping: true } as never }),
    db.collection('customer_signals').createIndex({ orgId: 1, isActiveTenured: 1 }),
    db.collection('customer_signals').createIndex({ orgId: 1, isDormantTenured: 1 }),
    // audits
    db.collection('promotion_audits').createIndex({ orgId: 1, schemeId: 1, at: -1 }),
    db.collection('promotion_audits').createIndex({ orgId: 1, actorClerkId: 1, at: -1 }),
    // daily stats
    db.collection('scheme_daily_stats').createIndex({ orgId: 1, schemeId: 1, date: 1 }, { unique: true }),
    // issue jobs
    db.collection('scheme_issue_jobs').createIndex({ schemeId: 1, status: 1 }),
    db.collection('rfm_thresholds').createIndex({ version: 1 }, { unique: true }),
    // distributed primitives
    db.collection('rate_limit_buckets').createIndex({ key: 1 }, { unique: true }),
    db.collection('rate_limit_buckets').createIndex({ resetAt: 1 }, { expireAfterSeconds: 0 } as never),
    db.collection('distributed_locks').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 } as never),
    db.collection('integration_cursors').createIndex({ orgId: 1, provider: 1 }, { unique: true }),
    db.collection('outbox_events').createIndex({ orgId: 1, eventKey: 1 }, { unique: true }),
    db.collection('outbox_events').createIndex({ orgId: 1, status: 1, availableAt: 1, lockedUntil: 1 }),
    db.collection('order_events').createIndex({ orgId: 1, orderId: 1, at: 1 }),
    db.collection('email_reviews').createIndex({ orgId: 1, gmailMessageId: 1 }, { unique: true }),
    db.collection('email_reviews').createIndex({ orgId: 1, status: 1, createdAt: -1 }),
    db.collection('inbound_order_drafts').createIndex({ orgId: 1, gmailMessageId: 1 }, { unique: true }),
    db.collection('inbound_order_drafts').createIndex({ orgId: 1, status: 1, createdAt: -1 }),
    db.collection('integration_credentials').createIndex({ orgId: 1, provider: 1 }, { unique: true }),
    db.collection('oauth_states').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('inventory_movements').createIndex({ orgId: 1, eventKey: 1 }, { unique: true }),
    db.collection('inventory_movements').createIndex({ orgId: 1, productId: 1, at: -1, _id: -1 }),
    db.collection('inventory_reservations').createIndex({ orgId: 1, orderId: 1, productId: 1 }, { unique: true }),
    db.collection('shipments').createIndex({ orgId: 1, requestKey: 1 }, { unique: true }),
    db.collection('shipments').createIndex({ orgId: 1, orderId: 1, shippedAt: -1 }),
    db.collection('return_authorizations').createIndex({ orgId: 1, requestKey: 1 }, { unique: true }),
    db.collection('return_authorizations').createIndex({ orgId: 1, orderId: 1, status: 1 }),
    db.collection('financial_credits').createIndex({ orgId: 1, requestKey: 1 }, { unique: true }),
    db.collection('financial_credits').createIndex({ orgId: 1, orderId: 1, createdAt: -1 }),
    db.collection('semantic_memory').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('ai_source_controls').createIndex({ orgId: 1, kind: 1, refId: 1 }, { unique: true }),
    db.collection('conversations').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('orders').createIndex({ orgId: 1, 'products.productId': 1, date: 1 }),
    // Flow Point Phase 0 (Shopify D2C scoreboard)
    db.collection('shop_connections').createIndex(
      { orgId: 1 },
      { unique: true, partialFilterExpression: { status: 'active' } }
    ),
    db.collection('shop_connections').createIndex({ shopDomain: 1 }, { unique: true }),
    db.collection('flowpoint_inventory').createIndex(
      { orgId: 1, shopifyVariantId: 1 },
      { unique: true }
    ),
    db.collection('flowpoint_inventory').createIndex({ orgId: 1, lane: 1, rankScore: -1 }),
    db.collection('flowpoint_inventory').createIndex({ orgId: 1, costSource: 1 }),
    db.collection('flowpoint_orders').createIndex({ orgId: 1, shopifyOrderId: 1 }, { unique: true }),
    db.collection('flowpoint_orders').createIndex({ orgId: 1, processedAt: -1 }),
    db.collection('flowpoint_orders').createIndex({ orgId: 1, 'lineItems.shopifyVariantId': 1 }),
    db.collection('action_events').createIndex({ orgId: 1, createdAt: -1 }),
    db.collection('action_events').createIndex({ orgId: 1, kind: 1, createdAt: -1 }),
    db.collection('org_billing').createIndex({ orgId: 1 }, { unique: true }),
    db.collection('sync_cursors').createIndex(
      { orgId: 1, shopDomain: 1, resource: 1 },
      { unique: true }
    ),
    db.collection('webhook_receipts').createIndex({ shopDomain: 1, webhookId: 1 }, { unique: true }),
    db.collection('shopify_jobs').createIndex({ orgId: 1, status: 1, createdAt: 1 }),
    db.collection('reference_products').createIndex({ orgId: 1, barcode: 1 }, { unique: true }),
    db.collection('reference_prices').createIndex({ orgId: 1, productCode: 1, observedOn: 1 }, { unique: true }),
    db.collection('reference_fx').createIndex({ orgId: 1, pair: 1, rateDate: 1 }, { unique: true }),
    db.collection('reference_mandi').createIndex({ orgId: 1, market: 1, commodity: 1, arrivalDate: 1 }, { unique: true }),
    db.collection('scoreboard_recompute_requests').createIndex({ orgId: 1, status: 1, createdAt: -1 }),
    db.collection('shopify_jobs').createIndex({ orgId: 1, status: 1, createdAt: 1 }),
    db.collection('allocation_shortages').createIndex({ orgId: 1, orderId: 1, updatedAt: -1 }),
    db.collection('allocation_requests').createIndex({ orgId: 1, requestKey: 1 }, { unique: true }),
    db.collection('partial_cancellations').createIndex({ orgId: 1, requestKey: 1 }, { unique: true }),
    db.collection('carrier_jobs').createIndex({ orgId: 1, status: 1, createdAt: 1 }),
    db.collection('carrier_jobs').createIndex({ orgId: 1, requestKey: 1 }, { unique: true }),
    db.collection('shipment_tracking_events').createIndex({ orgId: 1, webhookId: 1 }, { unique: true }),
    db.collection('shipment_tracking_events').createIndex({ orgId: 1, shipmentId: 1, at: -1 }),
    db.collection('notification_jobs').createIndex({ orgId: 1, status: 1, createdAt: 1 }),
    db.collection('tracking_link_rotations').createIndex({ orgId: 1, requestKey: 1 }, { unique: true }),
    db.collection('exceptions').createIndex({ orgId: 1, dedupeKey: 1 }, { unique: true }),
    db.collection('exceptions').createIndex({ orgId: 1, queue: 1, status: 1, ageBaseAt: 1 }),
    db.collection('inventory').createIndex({ orgId: 1, name: 1, _id: 1 }),
    db.collection('promotion_schemes').createIndex({ orgId: 1, status: 1, 'limits.validUntil': -1, priority: -1, _id: -1 }),
    db.collection('coupons').createIndex({ orgId: 1, issuedAt: -1, _id: -1 }),
    db.collection('errors').createIndex({ orgId: 1, timestamp: -1, _id: -1 }),
    db.collection('feedback').createIndex({ orgId: 1, createdAt: -1, _id: -1 }),
    db.collection('order_events').createIndex({ orgId: 1, orderId: 1, at: 1, _id: 1 }),
    db.collection('orders').createIndex({ orgId: 1, date: -1, time: -1, _id: -1 }),
    db.collection('orders').createIndex({ orgId: 1, status: 1, date: -1, time: -1, _id: -1 }),
    db.collection('shipments').createIndex({ orgId: 1, orderId: 1, shippedAt: -1, _id: -1 }),
    db.collection('return_authorizations').createIndex({ orgId: 1, orderId: 1, requestedAt: -1, _id: -1 }),
    db.collection('financial_credits').createIndex({ orgId: 1, orderId: 1, createdAt: -1, _id: -1 }),
    db.collection('allocation_shortages').createIndex({ orgId: 1, orderId: 1, updatedAt: -1, _id: -1 }),
    db.collection('demo_uci_dealers').createIndex({ sourceId: 1, revenue: -1, _id: -1 }),
    db.collection('demo_uci_dealers').createIndex({ sourceId: 1, riskScore: -1, _id: -1 }),
    db.collection('demo_uci_dealers').createIndex({ sourceId: 1, outstanding: -1, _id: -1 }),
    db.collection('demo_uci_dealers').createIndex({ sourceId: 1, lastOrder: -1, _id: -1 }),
    db.collection('adapter_mappings').createIndex(
      { orgId: 1, providerId: 1, objectType: 1, externalId: 1 },
      { unique: true },
    ),
    db.collection('adapter_sync_jobs').createIndex(
      { orgId: 1, providerId: 1, idempotencyKey: 1 },
      { unique: true },
    ),
    db.collection('adapter_sync_jobs').createIndex(
      { orgId: 1, providerId: 1, status: 1, availableAt: 1, createdAt: 1 },
    ),
    db.collection('adapter_webhook_receipts').createIndex(
      { orgId: 1, providerId: 1, eventId: 1 },
      { unique: true },
    ),
    // Indexed tenant prefix search (normalized keys; see lib/search/prefix.ts)
    db.collection('orders').createIndex({ orgId: 1, nameKey: 1, date: -1, time: -1, _id: -1 }),
    db.collection('orders').createIndex({ orgId: 1, emailNormalized: 1, date: -1, time: -1, _id: -1 }),
    db.collection('orders').createIndex({ orgId: 1, phoneKey: 1, date: -1, time: -1, _id: -1 }),
    db.collection('inventory').createIndex({ orgId: 1, nameKey: 1, _id: 1 }),
    db.collection('inventory').createIndex({ orgId: 1, categoryKey: 1, name: 1, _id: 1 }),
    db.collection('inventory').createIndex({ orgId: 1, warehouseKey: 1, name: 1, _id: 1 }),
    db.collection('demo_uci_dealers').createIndex({ sourceId: 1, nameKey: 1 }),
    db.collection('demo_uci_dealers').createIndex({ sourceId: 1, dealerCodeKey: 1 }),
    db.collection('demo_uci_dealers').createIndex({ sourceId: 1, customerIdKey: 1 }),
  ];

  const results = await Promise.allSettled(ops);
  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected'
  );
  if (failures.length) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      'Required database indexes could not be created'
    );
  }
}

/**
 * Index DDL is deployment-owned: production app credentials must not need
 * schema-administration privileges. `scripts/apply-indexes.ts` (run by the
 * deployment pipeline with admin credentials) calls `ensureQueryIndexes`;
 * the runtime only *verifies* via `verifyQueryIndexes`. Local development
 * may opt back in with FLOWPILOT_APPLY_INDEXES=1.
 */
export function shouldApplyIndexesOnStartup(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.FLOWPILOT_APPLY_INDEXES === '1';
}

export interface CriticalIndexSpec {
  collection: string;
  key: Record<string, number>;
}

/** Subset whose absence degrades readiness (cursor feeds + indexed search). */
export const CRITICAL_INDEXES: CriticalIndexSpec[] = [
  { collection: 'orders', key: { orgId: 1, date: -1, time: -1, _id: -1 } },
  { collection: 'orders', key: { orgId: 1, nameKey: 1, date: -1, time: -1, _id: -1 } },
  { collection: 'orders', key: { orgId: 1, emailNormalized: 1, date: -1, time: -1, _id: -1 } },
  { collection: 'orders', key: { orgId: 1, phoneKey: 1, date: -1, time: -1, _id: -1 } },
  { collection: 'inventory', key: { orgId: 1, name: 1, _id: 1 } },
  { collection: 'inventory', key: { orgId: 1, nameKey: 1, _id: 1 } },
  { collection: 'inventory', key: { orgId: 1, categoryKey: 1, name: 1, _id: 1 } },
  { collection: 'inventory', key: { orgId: 1, warehouseKey: 1, name: 1, _id: 1 } },
  { collection: 'promotion_schemes', key: { orgId: 1, status: 1, 'limits.validUntil': -1, priority: -1, _id: -1 } },
  { collection: 'coupons', key: { orgId: 1, issuedAt: -1, _id: -1 } },
  { collection: 'errors', key: { orgId: 1, timestamp: -1, _id: -1 } },
  { collection: 'feedback', key: { orgId: 1, createdAt: -1, _id: -1 } },
  { collection: 'order_events', key: { orgId: 1, orderId: 1, at: 1, _id: 1 } },
  { collection: 'adapter_sync_jobs', key: { orgId: 1, providerId: 1, status: 1, availableAt: 1, createdAt: 1 } },
];

function sameKey(a: Record<string, unknown>, b: Record<string, number>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length && bKeys.every((key, index) => aKeys[index] === key && a[key] === b[key]);
}

/** Read-only existence check used by readiness probes and the deploy script. */
export async function verifyQueryIndexes(db: Db): Promise<{
  present: boolean;
  total: number;
  missing: CriticalIndexSpec[];
}> {
  const missing: CriticalIndexSpec[] = [];
  for (const spec of CRITICAL_INDEXES) {
    let found = false;
    try {
      const indexes = await db.collection(spec.collection).listIndexes().toArray();
      found = indexes.some((idx) => sameKey((idx as { key?: Record<string, unknown> }).key ?? {}, spec.key));
    } catch {
      found = false;
    }
    if (!found) missing.push(spec);
  }
  return { present: missing.length === 0, total: CRITICAL_INDEXES.length, missing };
}
