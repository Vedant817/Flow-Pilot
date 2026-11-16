import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IOrgBilling extends Document {
  orgId: string;
  plan: 'free' | 'pro';
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  status: 'none' | 'active' | 'past_due' | 'canceled';
  currentPeriodEnd?: Date;
  updatedAt: Date;
}

const OrgBillingSchema = new Schema<IOrgBilling>(
  {
    orgId: { type: String, required: true },
    plan: { type: String, required: true, enum: ['free', 'pro'], default: 'free' },
    stripeCustomerId: { type: String },
    stripeSubscriptionId: { type: String },
    status: {
      type: String,
      required: true,
      enum: ['none', 'active', 'past_due', 'canceled'],
      default: 'none',
    },
    currentPeriodEnd: { type: Date },
  },
  { collection: 'org_billing', timestamps: true }
);

OrgBillingSchema.index({ orgId: 1 }, { unique: true });
OrgBillingSchema.index({ stripeCustomerId: 1 }, { sparse: true });

export const OrgBilling: Model<IOrgBilling> =
  mongoose.models.OrgBilling || mongoose.model<IOrgBilling>('OrgBilling', OrgBillingSchema);
