import mongoose, { Schema, Document, Model } from 'mongoose';

export interface ISyncCursor extends Document {
  orgId: string;
  shopDomain: string;
  resource: 'products' | 'orders' | 'inventory_levels';
  cursor?: string;
  lastSuccessAt?: Date;
  updatedAt: Date;
}

const SyncCursorSchema = new Schema<ISyncCursor>(
  {
    orgId: { type: String, required: true },
    shopDomain: { type: String, required: true, lowercase: true, trim: true },
    resource: {
      type: String,
      required: true,
      enum: ['products', 'orders', 'inventory_levels'],
    },
    cursor: { type: String },
    lastSuccessAt: { type: Date },
  },
  { collection: 'sync_cursors', timestamps: true }
);

SyncCursorSchema.index({ orgId: 1, shopDomain: 1, resource: 1 }, { unique: true });

export const SyncCursor: Model<ISyncCursor> =
  mongoose.models.SyncCursor || mongoose.model<ISyncCursor>('SyncCursor', SyncCursorSchema);
