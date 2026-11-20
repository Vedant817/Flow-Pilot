import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IShopConnection extends Document {
  orgId: string;
  shopDomain: string;
  shopifyShopId: string;
  accessTokenEnc: string;
  refreshTokenEnc?: string;
  accessTokenExpiresAt?: Date;
  refreshTokenExpiresAt?: Date;
  scopes: string[];
  installedAt: Date;
  uninstalledAt?: Date;
  status: 'active' | 'uninstalled' | 'error';
  lastSyncAt?: Date;
  lastSyncStatus?: 'healthy' | 'degraded' | 'unhealthy' | 'never';
  lastSyncError?: string;
  webhookSecretEnc?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ShopConnectionSchema = new Schema<IShopConnection>(
  {
    orgId: { type: String, required: true },
    shopDomain: { type: String, required: true, lowercase: true, trim: true },
    shopifyShopId: { type: String, required: true },
    accessTokenEnc: { type: String, required: true },
    refreshTokenEnc: { type: String },
    accessTokenExpiresAt: { type: Date },
    refreshTokenExpiresAt: { type: Date },
    scopes: { type: [String], required: true, default: [] },
    installedAt: { type: Date, required: true, default: Date.now },
    uninstalledAt: { type: Date },
    status: {
      type: String,
      required: true,
      enum: ['active', 'uninstalled', 'error'],
      default: 'active',
    },
    lastSyncAt: { type: Date },
    lastSyncStatus: {
      type: String,
      enum: ['healthy', 'degraded', 'unhealthy', 'never'],
      default: 'never',
    },
    lastSyncError: { type: String },
    webhookSecretEnc: { type: String },
  },
  { collection: 'shop_connections', timestamps: true }
);

ShopConnectionSchema.index(
  { orgId: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } }
);
ShopConnectionSchema.index({ shopDomain: 1 }, { unique: true });

export const ShopConnection: Model<IShopConnection> =
  mongoose.models.ShopConnection ||
  mongoose.model<IShopConnection>('ShopConnection', ShopConnectionSchema);
