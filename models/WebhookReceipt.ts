import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IWebhookReceipt extends Document {
  shopDomain: string;
  webhookId: string;
  topic?: string;
  receivedAt: Date;
}

const WebhookReceiptSchema = new Schema<IWebhookReceipt>(
  {
    shopDomain: { type: String, required: true, lowercase: true, trim: true },
    webhookId: { type: String, required: true },
    topic: { type: String },
    receivedAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'webhook_receipts', timestamps: false }
);

WebhookReceiptSchema.index({ shopDomain: 1, webhookId: 1 }, { unique: true });

export const WebhookReceipt: Model<IWebhookReceipt> =
  mongoose.models.WebhookReceipt ||
  mongoose.model<IWebhookReceipt>('WebhookReceipt', WebhookReceiptSchema);
