import { createHash, randomUUID } from 'crypto';
import { matchesSignals } from '@/lib/promotions/engine';
import { generateCouponCode, generateHoldoutCode, isHoldout } from '@/lib/promotions/hash';

export interface IssuanceCursor {
  project(spec: Record<string, number>): IssuanceCursor;
  sort(spec: Record<string, number>): IssuanceCursor;
  limit(n: number): IssuanceCursor;
  toArray(): Promise<Array<Record<string, any>>>;
}

export interface IssuanceCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, any> | null>;
  find(filter: Record<string, unknown>, options?: Record<string, unknown>): IssuanceCursor;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<Record<string, any> | null>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  bulkWrite(ops: unknown[], options?: Record<string, unknown>): Promise<{ upsertedCount?: number }>;
  countDocuments(filter: Record<string, unknown>): Promise<number>;
}

export interface IssuanceSession {
  withTransaction(fn: () => Promise<void>): Promise<void>;
  endSession(): Promise<void>;
}

export interface IssuanceDb {
  collection(name: string): IssuanceCollection;
  startSession?: () => Promise<IssuanceSession>;
}

export interface IssueRunResult {
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  issued: number;
  holdout: number;
  failed: number;
  totalEligible: number;
  lastEmail: string | null;
}

const SIGNAL_PROJECTION = {
  emailNormalized: 1,
  isRegular: 1,
  isActiveTenured: 1,
  isSlipping: 1,
  isDormantTenured: 1,
  priceEstimated: 1,
  medianInterval: 1,
  recencyDays: 1,
  tenureDays: 1,
  frequency: 1,
  monetaryUnits: 1,
  monetaryValueMinor: 1,
  cv: 1,
  madRatio: 1,
  segment: 1,
  expectedInterval: 1,
  expectedIntervalsExcludedLast: 1,
  insufficientData: 1,
};

export function eligibilityVersionOf(scheme: Record<string, any>): string {
  const hash = createHash('sha256')
    .update(JSON.stringify(scheme.eligibility ?? {}))
    .digest('hex')
    .slice(0, 12);
  return `${scheme.version ?? 0}:${hash}`;
}

/** Deterministic eligible-customer plan for a scheme (sorted by email). */
export async function planIssuance(
  db: IssuanceDb,
  orgId: string,
  scheme: Record<string, any>,
): Promise<string[]> {
  const signals = await db
    .collection('customer_signals')
    .find({ orgId })
    .project(SIGNAL_PROJECTION)
    .sort({ emailNormalized: 1 })
    .limit(50_000)
    .toArray();

  const tolerance = scheme.eligibility?.cadence?.toleranceMultiplier ?? 1.5;
  const eligible = signals
    .filter((sig) => matchesSignals(sig as never, scheme.eligibility, { toleranceOverride: tolerance }))
    .map((sig) => String(sig.emailNormalized).toLowerCase().trim())
    .filter(Boolean)
    .sort();

  const maxGlobal = scheme.limits?.maxRedemptionsGlobal;
  if (typeof maxGlobal === 'number') {
    const remaining = Math.max(0, maxGlobal - Number(scheme.counters?.redeemed ?? 0));
    return eligible.slice(0, remaining);
  }
  return eligible;
}

function benefitSnapshot(scheme: Record<string, any>) {
  return {
    type: scheme.benefitType,
    valueMinor: scheme.benefitValueMinor,
    maxDiscountMinor: scheme.maxDiscountMinor,
    setupFeeMinor: scheme.setupFeeMinor,
  };
}

/**
 * Run one bounded slice of a queued/running issuance job. Each batch commits
 * coupons, scheme counters and the job checkpoint together (one Mongo
 * transaction when the db provides sessions), so a crash mid-job resumes
 * from the last committed batch without losing or double-counting counters.
 */
export async function runIssuanceSlice(
  db: IssuanceDb,
  jobId: string,
  options?: {
    batchSize?: number;
    maxBatches?: number;
    now?: Date;
    scheduleRenewal?: () => Promise<void>;
  },
): Promise<IssueRunResult> {
  const now = options?.now ?? new Date();
  const batchSize = Math.max(1, Math.min(1000, options?.batchSize ?? 500));
  const maxBatches = Math.max(1, Math.min(20, options?.maxBatches ?? 4));
  const leaseOwner = randomUUID();

  const jobs = db.collection('scheme_issue_jobs');
  const claimed = await jobs.findOneAndUpdate(
    { _id: jobId, status: { $in: ['queued', 'running', 'failed'] } },
    {
      $set: {
        status: 'running',
        leaseOwner,
        lockedUntil: new Date(now.getTime() + 300_000),
        startedAt: now,
      },
      $unset: { error: '' },
    },
    { returnDocument: 'after' },
  );
  if (!claimed) throw new Error('Issue job not found or not resumable');

  const orgId = String(claimed.orgId);
  const schemeId = claimed.schemeId;
  let issuedTotal = Number(claimed.issued ?? 0);
  let holdoutTotal = Number(claimed.holdout ?? 0);
  let failedTotal = Number(claimed.failed ?? 0);
  let lastEmail: string | null = claimed.checkpoint?.lastEmail ?? null;
  const batches: Array<{ index: number; issued: number; holdout: number; failed: number; at: Date }> =
    [...(claimed.checkpoint?.batches ?? [])];

  try {
    if (claimed.cancelRequested) {
      await jobs.updateOne(
        { _id: jobId, orgId, leaseOwner },
        { $set: { status: 'cancelled', completedAt: now }, $unset: { leaseOwner: '', lockedUntil: '' } },
      );
      return { status: 'cancelled', issued: issuedTotal, holdout: holdoutTotal, failed: failedTotal, totalEligible: Number(claimed.totalEligible ?? 0), lastEmail };
    }

    const scheme = await db.collection('promotion_schemes').findOne({ _id: schemeId, orgId });
    if (!scheme) throw new Error('Scheme not found');
    if (scheme.status !== 'active') throw new Error(`Scheme must be active, current ${scheme.status}`);

    let eligible = await planIssuance(db, orgId, scheme);
    const version = eligibilityVersionOf(scheme);
    if (!claimed.eligibilityVersion) {
      await jobs.updateOne(
        { _id: jobId, orgId, leaseOwner },
        { $set: { eligibilityVersion: version, totalEligible: eligible.length } },
      );
    }
    if (lastEmail) eligible = eligible.filter((email) => email > lastEmail!);

    const coupons = db.collection('coupons');
    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex++) {
      if (batchIndex > 0 || lastEmail) {
        const fresh = await jobs.findOne({ _id: jobId, orgId });
        if (fresh?.cancelRequested) {
          await jobs.updateOne(
            { _id: jobId, orgId, leaseOwner },
            { $set: { status: 'cancelled', completedAt: now }, $unset: { leaseOwner: '', lockedUntil: '' } },
          );
          return { status: 'cancelled', issued: issuedTotal, holdout: holdoutTotal, failed: failedTotal, totalEligible: Number(claimed.totalEligible ?? eligible.length), lastEmail };
        }
      }
      if (eligible.length === 0) break;
      await options?.scheduleRenewal?.().catch(() => undefined);

      const chunk = eligible.slice(0, batchSize);
      eligible = eligible.slice(batchSize);
      const emails = chunk;

      const [existingDocs, perCustomerDocs] = await Promise.all([
        coupons.find({ orgId, schemeId, emailNormalized: { $in: emails } }).project({ emailNormalized: 1, status: 1 }).toArray(),
        scheme.maxSchemesPerCustomer != null
          ? coupons.find({ orgId, emailNormalized: { $in: emails }, status: { $in: ['issued', 'redeemed'] } }).project({ emailNormalized: 1 }).toArray()
          : Promise.resolve([] as Array<Record<string, any>>),
      ]);
      const existingByEmail = new Map(existingDocs.map((d) => [String(d.emailNormalized).toLowerCase(), String(d.status)]));
      const perCustomerCount = new Map<string, number>();
      for (const doc of perCustomerDocs) {
        const key = String(doc.emailNormalized).toLowerCase();
        perCustomerCount.set(key, (perCustomerCount.get(key) ?? 0) + 1);
      }

      const ops: unknown[] = [];
      let plannedIssued = 0;
      let plannedHoldout = 0;
      const batchEmails: string[] = [];
      for (const email of emails) {
        if (existingByEmail.has(email)) continue;
        if (scheme.maxSchemesPerCustomer != null && (perCustomerCount.get(email) ?? 0) >= scheme.maxSchemesPerCustomer) continue;
        const holdoutFlag = isHoldout(String(schemeId), email, scheme.holdoutPercent ?? 10);
        const code = holdoutFlag
          ? generateHoldoutCode(String(schemeId), email)
          : generateCouponCode(scheme.code, 12);
        ops.push({
          updateOne: {
            filter: { orgId, emailNormalized: email, schemeId },
            update: {
              $setOnInsert: {
                code,
                schemeId,
                schemeCodeDenorm: scheme.code,
                orgId,
                email,
                emailNormalized: email,
                benefitSnapshot: benefitSnapshot(scheme),
                status: holdoutFlag ? 'holdout' : 'issued',
                issuedAt: now,
                expiresAt: scheme.limits?.validUntil,
              },
            },
            upsert: true,
          },
        });
        batchEmails.push(email);
        if (holdoutFlag) plannedHoldout++; else plannedIssued++;
      }

      const commitBatch = async (session?: unknown) => {
        if (ops.length > 0) {
          await coupons.bulkWrite(ops, session ? { session } : undefined);
        }
        // Exact deltas: recount this batch's emails after the write.
        const afterDocs = ops.length
          ? await coupons.find(
              { orgId, schemeId, emailNormalized: { $in: batchEmails } },
              session ? { session } : undefined,
            ).project({ emailNormalized: 1, status: 1 }).toArray()
          : [];
        let issuedDelta = 0;
        let holdoutDelta = 0;
        for (const doc of afterDocs) {
          const email = String(doc.emailNormalized).toLowerCase();
          if (existingByEmail.has(email)) continue;
          if (doc.status === 'issued') issuedDelta++;
          else if (doc.status === 'holdout') holdoutDelta++;
        }
        const failedDelta = Math.max(0, ops.length - issuedDelta - holdoutDelta);
        issuedTotal += issuedDelta;
        holdoutTotal += holdoutDelta;
        failedTotal += failedDelta;
        lastEmail = emails[emails.length - 1] ?? lastEmail;
        batches.push({ index: batches.length, issued: issuedDelta, holdout: holdoutDelta, failed: failedDelta, at: now });

        await db.collection('promotion_schemes').updateOne(
          { _id: schemeId, orgId },
          { $inc: { 'counters.issued': issuedDelta, 'counters.holdout': holdoutDelta } },
          session ? { session } : undefined,
        );
        await jobs.updateOne(
          { _id: jobId, orgId, leaseOwner },
          {
            $set: {
              issued: issuedTotal,
              holdout: holdoutTotal,
              failed: failedTotal,
              checkpoint: { lastEmail, batches },
              lockedUntil: new Date(now.getTime() + 300_000),
            },
          },
          session ? { session } : undefined,
        );
      };

      if (db.startSession && ops.length > 0) {
        const session = await db.startSession();
        try {
          await session.withTransaction(() => commitBatch(session));
        } finally {
          await session.endSession().catch(() => undefined);
        }
      } else {
        await commitBatch();
      }
      if (eligible.length === 0) break;
    }

    const done = eligible.length === 0;
    await jobs.updateOne(
      { _id: jobId, orgId, leaseOwner },
      {
        $set: {
          status: done ? 'completed' : 'running',
          ...(done ? { completedAt: now } : {}),
          issued: issuedTotal,
          holdout: holdoutTotal,
          failed: failedTotal,
          checkpoint: { lastEmail, batches },
        },
        ...(done ? { $unset: { leaseOwner: '', lockedUntil: '' } } : {}),
      },
    );
    return {
      status: done ? 'completed' : 'running',
      issued: issuedTotal,
      holdout: holdoutTotal,
      failed: failedTotal,
      totalEligible: Number(claimed.totalEligible ?? 0),
      lastEmail,
    };
  } catch (error) {
    await jobs.updateOne(
      { _id: jobId, orgId, leaseOwner },
      {
        $set: {
          status: 'failed',
          error: String(error instanceof Error ? error.message : error).slice(0, 500),
          issued: issuedTotal,
          holdout: holdoutTotal,
          failed: failedTotal,
          checkpoint: { lastEmail, batches },
        },
        $unset: { leaseOwner: '', lockedUntil: '' },
      },
    ).catch(() => undefined);
    throw error;
  }
}
