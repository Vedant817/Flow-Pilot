import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * Flow Point inventory projection. Kept in its own collection so the existing
 * distributor inventory (models/Inventory.ts, collection `inventory`) is not
 * overwritten by the Phase 0 Shopify schema.
 */
export interface IFlowInventory extends Document {
  orgId: string;
  shopDomain: string;
  shopifyProductId: string;
  shopifyVariantId: string;
  shopifyInventoryItemId?: string;
  sku?: string;
  title: string;
  variantTitle?: string;
  locationId?: string;
  quantityOnHand: number;
  /** Selling price INR — never used as a cost input. */
  priceInr: number;
  unitCostInr?: number;
  costSource: 'shopify' | 'csv' | 'missing';
  abcClass: 'A' | 'B' | 'C';
  velocityScore: number;
  turnoverRatio: number;
  ageDays: number;
  demandTrend: 'increasing' | 'decreasing' | 'stable' | 'no_data';
  seasonalPattern: boolean;
  inrAtRisk?: number | null;
  daysOfCover?: number | null;
  lane: 'A_PROTECT' | 'C_KILL' | 'B_WATCH';
  rankScore: number;
  reasonLine: string;
  snoozedUntil?: Date;
  snoozeReason?: string;
  metricsComputedAt: Date;
  shopifyUpdatedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const FlowInventorySchema = new Schema<IFlowInventory>(
  {
    orgId: { type: String, required: true },
    shopDomain: { type: String, required: true, lowercase: true, trim: true },
    shopifyProductId: { type: String, required: true },
    shopifyVariantId: { type: String, required: true },
    shopifyInventoryItemId: { type: String },
    sku: { type: String, trim: true },
    title: { type: String, required: true },
    variantTitle: { type: String },
    locationId: { type: String },
    quantityOnHand: { type: Number, required: true, default: 0 },
    priceInr: { type: Number, required: true, default: 0, min: 0 },
    unitCostInr: { type: Number, min: 0 },
    costSource: {
      type: String,
      required: true,
      enum: ['shopify', 'csv', 'missing'],
      default: 'missing',
    },
    abcClass: { type: String, required: true, enum: ['A', 'B', 'C'], default: 'C' },
    velocityScore: { type: Number, required: true, default: 0, min: 0 },
    turnoverRatio: { type: Number, required: true, default: 0, min: 0 },
    ageDays: { type: Number, required: true, default: 0, min: 0 },
    demandTrend: {
      type: String,
      required: true,
      enum: ['increasing', 'decreasing', 'stable', 'no_data'],
      default: 'no_data',
    },
    seasonalPattern: { type: Boolean, required: true, default: false },
    inrAtRisk: { type: Number, default: null },
    daysOfCover: { type: Number, default: null },
    lane: {
      type: String,
      required: true,
      enum: ['A_PROTECT', 'C_KILL', 'B_WATCH'],
      default: 'B_WATCH',
    },
    rankScore: { type: Number, required: true, default: 0 },
    // Populated by the scoreboard computation; never a write-time requirement.
    reasonLine: { type: String, default: '' },
    snoozedUntil: { type: Date },
    snoozeReason: { type: String },
    metricsComputedAt: { type: Date, required: true, default: Date.now },
    shopifyUpdatedAt: { type: Date },
  },
  { collection: 'flowpoint_inventory', timestamps: true }
);

FlowInventorySchema.index({ orgId: 1, shopifyVariantId: 1 }, { unique: true });
FlowInventorySchema.index({ orgId: 1, lane: 1, rankScore: -1 });
FlowInventorySchema.index({ orgId: 1, costSource: 1 });
FlowInventorySchema.index({ orgId: 1, sku: 1 }, { sparse: true });

export const FlowInventory: Model<IFlowInventory> =
  mongoose.models.FlowInventory ||
  mongoose.model<IFlowInventory>('FlowInventory', FlowInventorySchema);
