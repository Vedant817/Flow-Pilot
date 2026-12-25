export type AppRole =
  | 'admin'
  | 'finance'
  | 'commercial'
  | 'inventory'
  | 'warehouse'
  | 'operator'
  | 'viewer';

export type Permission =
  | 'orders:write'
  | 'inventory:write'
  | 'pricing:write'
  | 'promotions:write'
  | 'promotions:approve'
  | 'returns:approve'
  | 'admin:operate';

const ROLE_PERMISSIONS: Record<AppRole, ReadonlySet<Permission>> = {
  admin: new Set([
    'orders:write',
    'inventory:write',
    'pricing:write',
    'promotions:write',
    'promotions:approve',
    'returns:approve',
    'admin:operate',
  ]),
  finance: new Set([
    'pricing:write',
    'promotions:write',
    'promotions:approve',
    'returns:approve',
  ]),
  commercial: new Set(['promotions:write']),
  inventory: new Set(['inventory:write']),
  warehouse: new Set(['orders:write', 'inventory:write']),
  operator: new Set(['orders:write']),
  viewer: new Set(),
};

export function normalizeRole(role: string | undefined): AppRole {
  const normalized = role?.trim().toLowerCase().replace(/^org:/, '') ?? '';
  return normalized in ROLE_PERMISSIONS ? normalized as AppRole : 'viewer';
}

export function hasPermission(
  role: string | undefined,
  permission: Permission
): boolean {
  return ROLE_PERMISSIONS[normalizeRole(role)].has(permission);
}

export function addWorkspaceScope<T extends Record<string, unknown>>(
  orgId: string,
  filter: T
): Omit<T, 'orgId'> & { orgId: string } {
  return { ...filter, orgId };
}

/**
 * Enterprise authorization contract.
 *
 * Every protected surface (API route, scheduled job or AI tool) declares one
 * capability from this matrix. The access level decides *who may attempt* the
 * operation; an optional permission decides *what they may do* once the
 * workspace is known. Keeping this in one place makes the permission surface
 * auditable and lets a denial happen before any database or network work.
 */
export type AccessLevel = 'public' | 'tenant' | 'service' | 'admin';

export type CapabilityId =
  | 'public.trackOrder'
  | 'public.health'
  | 'public.adapterWebhook'
  | 'public.gmailWebhook'
  | 'public.shopifyWebhook'
  | 'public.stripeWebhook'
  | 'public.carrierWebhook'
  | 'service.outbox'
  | 'service.couponExpiry'
  | 'service.shopifySync'
  | 'service.adapterSync'
  | 'service.carrierProcess'
  | 'service.schemeIssue'
  | 'service.signalRebuild'
  | 'service.backfill'
  | 'tenant.orders.read'
  | 'tenant.orders.write'
  | 'tenant.orders.operate'
  | 'tenant.inventory.read'
  | 'tenant.inventory.write'
  | 'tenant.pricing.write'
  | 'tenant.promotions.read'
  | 'tenant.promotions.write'
  | 'tenant.promotions.approve'
  | 'tenant.analytics.read'
  | 'tenant.scoreboard.read'
  | 'tenant.sync.read'
  | 'tenant.scoreboard.act'
  | 'tenant.costs.write'
  | 'tenant.billing.manage'
  | 'tenant.coupons.read'
  | 'tenant.coupons.write'
  | 'tenant.copilot.use'
  | 'tenant.email.read'
  | 'tenant.email.write'
  | 'tenant.feedback.write'
  | 'tenant.feedback.read'
  | 'tenant.errors.read'
  | 'tenant.errors.write'
  | 'tenant.exceptions.read'
  | 'tenant.exceptions.write'
  | 'tenant.onboarding.read'
  | 'tenant.intelligence.read'
  | 'tenant.network.read'
  | 'tenant.reference.read'
  | 'admin.operate'
  | 'admin.shopify.connect'
  | 'admin.gmail.connect';

export interface CapabilityDefinition {
  readonly access: AccessLevel;
  readonly permission?: Permission;
  readonly description: string;
}

export const CAPABILITIES: Readonly<Record<CapabilityId, CapabilityDefinition>> = {
  'public.trackOrder': {
    access: 'public',
    description: 'Opaque-token public order tracking; no session required.',
  },
  'public.health': {
    access: 'public',
    description: 'Liveness/readiness probes; aggregate dependency state only, no tenant data.',
  },
  'public.adapterWebhook': {
    access: 'public',
    description: 'Adapter webhooks verified by per-workspace HMAC signature before any processing.',
  },
  'public.gmailWebhook': {
    access: 'public',
    description: 'Gmail push ingress, authenticated by the webhook secret or verified OIDC token.',
  },
  'public.shopifyWebhook': {
    access: 'public',
    description: 'Shopify webhook ingress. Authenticity is the app-secret HMAC, not a Clerk session.',
  },
  'public.stripeWebhook': {
    access: 'public',
    description: 'Stripe webhook ingress. Authenticity is the endpoint signing secret.',
  },
  'public.carrierWebhook': {
    access: 'public',
    description: 'Carrier tracking webhook ingress. Authenticity is the carrier HMAC secret.',
  },
  'service.outbox': {
    access: 'service',
    permission: 'admin:operate',
    description: 'Drain the durable outbox for one workspace (maintenance actor).',
  },
  'service.couponExpiry': {
    access: 'service',
    permission: 'admin:operate',
    description: 'Expire issued coupons and lapsed schemes (maintenance actor).',
  },
  'service.carrierProcess': {
    access: 'service',
    permission: 'admin:operate',
    description: 'Drain carrier label and customer notification jobs.',
  },
  'service.shopifySync': {
    access: 'service',
    permission: 'admin:operate',
    description: 'Drain queued Shopify sync/recompute jobs for one workspace.',
  },
  'service.adapterSync': {
    access: 'service',
    permission: 'admin:operate',
    description: 'Drain queued ERP/WMS/accounting adapter sync jobs for one workspace.',
  },
  'service.schemeIssue': {
    access: 'service',
    permission: 'admin:operate',
    description: 'Run or inspect a coupon issuance job (maintenance actor).',
  },
  'service.signalRebuild': {
    access: 'service',
    permission: 'admin:operate',
    description: 'Rebuild materialized customer signals (maintenance actor).',
  },
  'service.backfill': {
    access: 'service',
    permission: 'admin:operate',
    description: 'Bounded workspace migration/backfill (maintenance actor).',
  },
  'tenant.orders.read': {
    access: 'tenant',
    description: 'Read orders in the active workspace.',
  },
  'tenant.orders.write': {
    access: 'tenant',
    permission: 'orders:write',
    description: 'Create canonical orders and drafts in the active workspace.',
  },
  'tenant.orders.operate': {
    access: 'tenant',
    permission: 'orders:write',
    description: 'Append operational events (shipments, returns) to an order.',
  },
  'tenant.inventory.read': {
    access: 'tenant',
    description: 'Read stock, movements and forecasts in the active workspace.',
  },
  'tenant.inventory.write': {
    access: 'tenant',
    permission: 'inventory:write',
    description: 'Adjust stock and catalog metadata in the active workspace.',
  },
  'tenant.pricing.write': {
    access: 'tenant',
    permission: 'pricing:write',
    description: 'Change approved catalog prices in the active workspace.',
  },
  'tenant.promotions.read': {
    access: 'tenant',
    description: 'Read schemes, coupons and promotion analytics in the active workspace.',
  },
  'tenant.promotions.write': {
    access: 'tenant',
    permission: 'promotions:write',
    description: 'Create and edit promotion schemes in the active workspace.',
  },
  'tenant.promotions.approve': {
    access: 'tenant',
    permission: 'promotions:approve',
    description: 'Approve a scheme created by another user (two-person rule).',
  },
  'tenant.analytics.read': {
    access: 'tenant',
    description: 'Read organizational analytics in the active workspace.',
  },
  'tenant.scoreboard.read': {
    access: 'tenant',
    description: 'Read the Flow Point inventory cash scoreboard.',
  },
  'tenant.sync.read': {
    access: 'tenant',
    description: 'Read Shopify connection freshness and sync counts.',
  },
  'tenant.scoreboard.act': {
    access: 'tenant',
    description: 'Record a Flow Point Act (deep link, export or snooze).',
  },
  'tenant.costs.write': {
    access: 'tenant',
    description: 'Upload unit costs for the Flow Point scoreboard (available on Free).',
  },
  'tenant.billing.manage': {
    access: 'tenant',
    permission: 'admin:operate',
    description: 'Start checkout or open the billing portal for the workspace.',
  },
  'tenant.coupons.read': {
    access: 'tenant',
    description: 'Look up coupons in the active workspace; PII reveal is separately gated.',
  },
  'tenant.coupons.write': {
    access: 'tenant',
    permission: 'promotions:write',
    description: 'Issue or revoke coupons in the active workspace.',
  },
  'tenant.copilot.use': {
    access: 'tenant',
    description: 'Invoke the policy-gated copilot in the active workspace.',
  },
  'tenant.email.read': {
    access: 'tenant',
    description: 'Read inbound drafts and reviews in the active workspace.',
  },
  'tenant.email.write': {
    access: 'tenant',
    permission: 'orders:write',
    description: 'Confirm drafts or apply reviewed amendments.',
  },
  'tenant.feedback.write': {
    access: 'tenant',
    description: 'Submit customer feedback in the active workspace.',
  },
  'tenant.feedback.read': {
    access: 'tenant',
    description: 'Read customer feedback in the active workspace.',
  },
  'tenant.errors.read': {
    access: 'tenant',
    description: 'Read operational exceptions in the active workspace.',
  },
  'tenant.exceptions.read': {
    access: 'tenant',
    description: 'Read role-scoped exception queues (contents further filtered by role).',
  },
  'tenant.exceptions.write': {
    access: 'tenant',
    description: 'Acknowledge, resolve or dismiss exceptions in queues the role owns.',
  },
  'tenant.onboarding.read': {
    access: 'tenant',
    description: 'Read workspace onboarding completeness.',
  },
  'tenant.errors.write': {
    access: 'tenant',
    permission: 'admin:operate',
    description: 'Bulk-clear operational exceptions in the active workspace.',
  },
  'tenant.intelligence.read': {
    access: 'tenant',
    description: 'Read derived intelligence (segments, anomalies) in the active workspace.',
  },
  'tenant.network.read': {
    access: 'tenant',
    description: 'Read the labeled public-demo dealer network catalog (not tenant data).',
  },
  'tenant.reference.read': {
    access: 'tenant',
    description: 'Read the attributed public reference catalog (not tenant stock).',
  },
  'admin.operate': {
    access: 'admin',
    permission: 'admin:operate',
    description: 'Administrative operations scoped to the active workspace.',
  },
  'admin.gmail.connect': {
    access: 'admin',
    permission: 'admin:operate',
    description: 'Connect or disconnect the workspace Gmail mailbox. Members cannot manage it.',
  },
  'admin.shopify.connect': {
    access: 'admin',
    permission: 'admin:operate',
    description: 'Install or reconnect the workspace Shopify shop. Members cannot connect a shop.',
  },
};

export function isCapabilityId(value: string): value is CapabilityId {
  return Object.prototype.hasOwnProperty.call(CAPABILITIES, value);
}

export function getCapability(id: string): CapabilityDefinition | undefined {
  return isCapabilityId(id) ? CAPABILITIES[id] : undefined;
}

export interface CapabilityDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

/**
 * Pure role-level decision used for tests, UI gating and fail-closed checks.
 * It never grants workspace access on its own: tenant capabilities still need
 * a verified active organization at request time.
 */
export function assertCapabilityForRole(
  role: string | undefined,
  id: string
): CapabilityDecision {
  const capability = getCapability(id);
  if (!capability) return { allowed: false, reason: 'Unknown capability' };
  if (capability.access === 'public') return { allowed: true };

  const normalized = normalizeRole(role);
  if (capability.access === 'service' || capability.access === 'admin') {
    if (normalized !== 'admin' || !capability.permission) {
      return { allowed: false, reason: 'Administrator access required' };
    }
    return hasPermission(normalized, capability.permission)
      ? { allowed: true }
      : { allowed: false, reason: `Missing permission: ${capability.permission}` };
  }

  if (capability.permission) {
    return hasPermission(normalized, capability.permission)
      ? { allowed: true }
      : { allowed: false, reason: `Missing permission: ${capability.permission}` };
  }
  return normalized === 'viewer'
    ? { allowed: false, reason: 'Workspace role required' }
    : { allowed: true };
}
