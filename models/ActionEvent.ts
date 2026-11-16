import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IActionEvent extends Document {
  orgId: string;
  shopDomain?: string;
  inventoryId?: string;
  shopifyVariantId?: string;
  kind:
    | 'deeplink_opened'
    | 'export_csv'
    | 'export_whatsapp'
    | 'snooze'
    | 'cost_csv_uploaded';
  inrActedOn: number;
  lane?: 'A_PROTECT' | 'C_KILL' | 'B_WATCH';
  meta?: Record<string, unknown>;
  actorUserId: string;
  createdAt: Date;
}

const ActionEventSchema = new Schema<IActionEvent>(
  {
    orgId: { type: String, required: true },
    shopDomain: { type: String, lowercase: true, trim: true },
    inventoryId: { type: String },
    shopifyVariantId: { type: String },
    kind: {
      type: String,
      required: true,
      enum: [
        'deeplink_opened',
        'export_csv',
        'export_whatsapp',
        'snooze',
        'cost_csv_uploaded',
      ],
    },
    inrActedOn: { type: Number, required: true, default: 0, min: 0 },
    lane: { type: String, enum: ['A_PROTECT', 'C_KILL', 'B_WATCH'] },
    meta: { type: Schema.Types.Mixed },
    actorUserId: { type: String, required: true },
  },
  { collection: 'action_events', timestamps: true }
);

ActionEventSchema.index({ orgId: 1, createdAt: -1 });
ActionEventSchema.index({ orgId: 1, kind: 1, createdAt: -1 });

export const ActionEvent: Model<IActionEvent> =
  mongoose.models.ActionEvent ||
  mongoose.model<IActionEvent>('ActionEvent', ActionEventSchema);
