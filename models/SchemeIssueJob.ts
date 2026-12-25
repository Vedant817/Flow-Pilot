import mongoose, { Schema, Document, Model, Types } from 'mongoose';

export type IssueJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface IssueBatchOutcome {
  index: number;
  issued: number;
  holdout: number;
  failed: number;
  at: Date;
}

export interface ISchemeIssueJob extends Document {
  _id: Types.ObjectId;
  orgId: string;
  schemeId: Types.ObjectId;
  status: IssueJobStatus;
  totalEligible: number;
  issued: number;
  holdout: number;
  failed: number;
  failedEmails: string[];
  startedAt: Date;
  completedAt?: Date;
  startedBy: string;
  error?: string;
  eligibilityVersion?: string;
  checkpoint?: { lastEmail: string | null; batches: IssueBatchOutcome[] };
  leaseOwner?: string;
  lockedUntil?: Date;
  cancelRequested?: boolean;
  updatedAt?: Date;
}

const SchemeIssueJobSchema = new Schema<ISchemeIssueJob>(
  {
    orgId: { type: String, required: true, default: 'default' },
    schemeId: { type: Schema.Types.ObjectId, ref: 'PromotionScheme', required: true },
    status: { type: String, enum: ['queued', 'running', 'completed', 'failed', 'cancelled'], default: 'queued', index: true },
    totalEligible: { type: Number, default: 0 },
    issued: { type: Number, default: 0 },
    holdout: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    failedEmails: { type: [String], default: [] },
    startedAt: { type: Date, default: () => new Date() },
    completedAt: { type: Date },
    startedBy: { type: String, required: true },
    error: { type: String },
    eligibilityVersion: { type: String },
    checkpoint: {
      type: new Schema(
        {
          lastEmail: { type: String, default: null },
          batches: {
            type: [
              new Schema(
                {
                  index: Number,
                  issued: Number,
                  holdout: Number,
                  failed: Number,
                  at: Date,
                },
                { _id: false },
              ),
            ],
            default: [],
          },
        },
        { _id: false },
      ),
      default: undefined,
    },
    leaseOwner: { type: String },
    lockedUntil: { type: Date },
    cancelRequested: { type: Boolean, default: false },
  },
  {
    collection: 'scheme_issue_jobs',
    timestamps: false,
  }
);

SchemeIssueJobSchema.index({ schemeId: 1, status: 1 });
SchemeIssueJobSchema.index({ orgId: 1, startedAt: -1 });

export const SchemeIssueJob: Model<ISchemeIssueJob> =
  mongoose.models.SchemeIssueJob || mongoose.model<ISchemeIssueJob>('SchemeIssueJob', SchemeIssueJobSchema);
