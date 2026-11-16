import mongoose, { Schema, Document, Model } from 'mongoose';

/** Thin Shopify order for velocity only — no customer PII (spec §14 L6). */
export interface IFlowOrder extends Document {
  orgId: string;
  shopDomain: string;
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

const FlowOrderSchema = new Schema<IFlowOrder>(
  {
    orgId: { type: String, required: true },
    shopDomain: { type: String, required: true, lowercase: true, trim: true },
    shopifyOrderId: { type: String, required: true },
    shopifyOrderNumber: { type: String },
    processedAt: { type: Date, required: true },
    financialStatus: { type: String },
    cancelledAt: { type: Date },
    lineItems: {
      type: [
        {
          _id: false,
          shopifyVariantId: { type: String, required: true },
          sku: { type: String },
          quantity: { type: Number, required: true, min: 0 },
          priceInr: { type: Number, required: true, min: 0 },
        },
      ],
      required: true,
      default: [],
    },
  },
  { collection: 'flowpoint_orders', timestamps: true }
);

FlowOrderSchema.index({ orgId: 1, shopifyOrderId: 1 }, { unique: true });
FlowOrderSchema.index({ orgId: 1, processedAt: -1 });
FlowOrderSchema.index({ orgId: 1, 'lineItems.shopifyVariantId': 1 });

export const FlowOrder: Model<IFlowOrder> =
  mongoose.models.FlowOrder || mongoose.model<IFlowOrder>('FlowOrder', FlowOrderSchema);
