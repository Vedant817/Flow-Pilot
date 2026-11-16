/**
 * Flow Point Phase 0 domain types.
 * Source: FlowPoint-BUILD_SPEC.md §4.2.
 *
 * These are plain data contracts. Persistence lives in the models/ layer and
 * every query must merge `{ orgId }` from the authenticated session.
 */

export type OrgId = string;
export type ShopDomain = string;

export type CostSource = 'shopify' | 'csv' | 'missing';
export type AbcClass = 'A' | 'B' | 'C';
export type ScoreboardLane = 'A_PROTECT' | 'C_KILL' | 'B_WATCH';
export type SyncHealth = 'healthy' | 'degraded' | 'unhealthy' | 'never';

export type ActionKind =
  | 'deeplink_opened'
  | 'export_csv'
  | 'export_whatsapp'
  | 'snooze'
  | 'cost_csv_uploaded';

export interface ShopConnection {
  _id: string;
  orgId: OrgId;
  shopDomain: ShopDomain;
  shopifyShopId: string;
  /** AES-GCM ciphertext; never log plaintext. */
  accessTokenEnc: string;
  scopes: string[];
  installedAt: Date;
  uninstalledAt?: Date;
  status: 'active' | 'uninstalled' | 'error';
  lastSyncAt?: Date;
  lastSyncStatus?: SyncHealth;
  lastSyncError?: string;
  webhookSecretEnc?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface InventoryDoc {
  _id: string;
  orgId: OrgId;
  shopDomain: ShopDomain;
  shopifyProductId: string;
  shopifyVariantId: string;
  shopifyInventoryItemId?: string;
  sku?: string;
  title: string;
  variantTitle?: string;
  locationId?: string;
  quantityOnHand: number;
  /** Selling price INR — NEVER use as cost. */
  priceInr: number;
  unitCostInr?: number;
  costSource: CostSource;
  abcClass: AbcClass;
  velocityScore: number;
  turnoverRatio: number;
  ageDays: number;
  demandTrend: 'increasing' | 'decreasing' | 'stable' | 'no_data';
  seasonalPattern: boolean;
  /** Set only when costSource !== 'missing'; otherwise null/absent. */
  inrAtRisk?: number | null;
  daysOfCover?: number | null;
  lane: ScoreboardLane;
  rankScore: number;
  reasonLine: string;
  snoozedUntil?: Date;
  snoozeReason?: string;
  metricsComputedAt: Date;
  shopifyUpdatedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** Thin order line for velocity — no customer PII (spec §14 L6). */
export interface OrderDoc {
  _id: string;
  orgId: OrgId;
  shopDomain: ShopDomain;
  shopifyOrderId: string;
  shopifyOrderNumber?: string;
  processedAt: Date;
  financialStatus?: string;
  cancelledAt?: Date;
  lineItems: Array<{
    shopifyVariantId: string;
    sku?: string;
    quantity: number;
    priceInr: number;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

export interface ActionEvent {
  _id: string;
  orgId: OrgId;
  shopDomain?: ShopDomain;
  inventoryId?: string;
  shopifyVariantId?: string;
  kind: ActionKind;
  /** ₹ attributed to this Act; 0 for snooze / cost upload. */
  inrActedOn: number;
  lane?: ScoreboardLane;
  meta?: Record<string, unknown>;
  actorUserId: string;
  createdAt: Date;
}

export interface OrgBilling {
  _id: string;
  orgId: OrgId;
  plan: 'free' | 'pro';
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  status: 'none' | 'active' | 'past_due' | 'canceled';
  currentPeriodEnd?: Date;
  updatedAt: Date;
}

export interface SyncCursor {
  _id: string;
  orgId: OrgId;
  shopDomain: ShopDomain;
  resource: 'products' | 'orders' | 'inventory_levels';
  cursor?: string;
  lastSuccessAt?: Date;
  updatedAt: Date;
}
