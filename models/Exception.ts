import mongoose, { Schema, Document, Model } from 'mongoose';

export type ExceptionQueue = 'warehouse' | 'inventory' | 'finance' | 'admin';
export type ExceptionSeverity = 'low' | 'medium' | 'high' | 'critical';
export type ExceptionStatus = 'open' | 'acknowledged' | 'resolved' | 'dismissed';

export interface ExceptionResolution {
  byUserId: string;
  action: 'acknowledge' | 'resolve' | 'dismiss' | 'auto_resolved';
  note?: string;
  at: Date;
}

export interface IException extends Document {
  orgId: string;
  queue: ExceptionQueue;
  kind: string;
  title: string;
  severity: ExceptionSeverity;
  dedupeKey: string;
  sourceType: string;
  sourceId: string;
  sourcePath: string;
  nextAction: string;
  ownerUserId?: string;
  ownerRole?: string;
  status: ExceptionStatus;
  ageBaseAt: Date;
  resolutions: ExceptionResolution[];
  createdAt: Date;
  updatedAt: Date;
}

const ResolutionSchema = new Schema<ExceptionResolution>(
  {
    byUserId: { type: String, required: true },
    action: { type: String, enum: ['acknowledge', 'resolve', 'dismiss', 'auto_resolved'], required: true },
    note: { type: String, maxlength: 500 },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const ExceptionSchema = new Schema<IException>(
  {
    orgId: { type: String, required: true },
    queue: { type: String, enum: ['warehouse', 'inventory', 'finance', 'admin'], required: true },
    kind: { type: String, required: true },
    title: { type: String, required: true, maxlength: 300 },
    severity: { type: String, enum: ['low', 'medium', 'high', 'critical'], required: true },
    dedupeKey: { type: String, required: true },
    sourceType: { type: String, required: true },
    sourceId: { type: String, required: true },
    sourcePath: { type: String, required: true },
    nextAction: { type: String, required: true, maxlength: 300 },
    ownerUserId: { type: String },
    ownerRole: { type: String },
    status: { type: String, enum: ['open', 'acknowledged', 'resolved', 'dismissed'], default: 'open' },
    ageBaseAt: { type: Date, required: true },
    resolutions: { type: [ResolutionSchema], default: [] },
  },
  { collection: 'exceptions', timestamps: true },
);

ExceptionSchema.index({ orgId: 1, dedupeKey: 1 }, { unique: true });
ExceptionSchema.index({ orgId: 1, queue: 1, status: 1, severity: 1, ageBaseAt: 1 });

export const ExceptionModel: Model<IException> =
  mongoose.models.Exception || mongoose.model<IException>('Exception', ExceptionSchema);
