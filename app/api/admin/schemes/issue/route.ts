import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { PromotionScheme } from '@/models/PromotionScheme';
import { readOptionalJsonObject } from '@/lib/validation/request';
import { SchemeIssueJob } from '@/models/SchemeIssueJob';
import { PromotionAudit } from '@/models/PromotionAudit';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { rateLimitAsync } from '@/lib/rate-limit';
import { acquireLock, refreshLock, releaseLock } from '@/lib/distributed-lock';
import {
  runIssuanceSlice,
  eligibilityVersionOf,
  type IssuanceDb,
} from '@/lib/promotions/issuance';

function jobSnapshot(job: Record<string, unknown>) {
  return {
    jobId: String(job._id),
    status: job.status,
    totalEligible: job.totalEligible ?? 0,
    issued: job.issued ?? 0,
    holdout: job.holdout ?? 0,
    failed: job.failed ?? 0,
    eligibilityVersion: job.eligibilityVersion ?? null,
    checkpoint: job.checkpoint ?? { lastEmail: null, batches: [] },
    error: job.error ?? null,
  };
}

async function runSlice(
  db: IssuanceDb,
  orgId: string,
  jobId: string,
  maxBatches: number | undefined,
  lockKey: string,
  owner: string,
) {
  return runIssuanceSlice(db, jobId, {
    maxBatches,
    scheduleRenewal: () => refreshLock(lockKey, 300_000, owner).then(() => undefined),
  }).then(async (result) => {
    const job = await db.collection('scheme_issue_jobs').findOne({ _id: jobId, orgId });
    return { result, job };
  });
}

export async function POST(req: NextRequest) {
  const limited = await rateLimitAsync(req, { windowMs: 60_000, max: 5, keyPrefix: 'issue' });
  if (!limited.ok) return NextResponse.json({ error: 'Rate limit exceeded' }, { status: 429, headers: { 'Retry-After': String(limited.retryAfterSec) } });

  let authCtx: Awaited<ReturnType<typeof requireCapability>>;
  try {
    authCtx = await requireCapability('service.schemeIssue', req);
  } catch (error) {
    const status = error instanceof AuthorizationError ? error.status : 401;
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Unauthorized' }, { status });
  }

  const body = await readOptionalJsonObject(req, { maxBytes: 16_384 });
  const orgId = authCtx.orgId;
  const owner = String(authCtx.userId);

  await dbConnect();

  // Cancel is a flag flip; the worker observes it between batches.
  if (body?.action === 'cancel') {
    if (!body.jobId) return NextResponse.json({ error: 'jobId required' }, { status: 400 });
    const job = await SchemeIssueJob.findOne({ _id: body.jobId, orgId });
    if (!job) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    if (job.status === 'completed' || job.status === 'cancelled') {
      return NextResponse.json(jobSnapshot(job.toObject() as unknown as Record<string, unknown>));
    }
    job.cancelRequested = true;
    if (job.status === 'queued' || job.status === 'failed') {
      job.status = 'cancelled';
      job.completedAt = new Date();
    }
    await job.save();
    await PromotionAudit.create({
      orgId,
      schemeId: job.schemeId,
      actorClerkId: authCtx.userId,
      actorEmail: authCtx.email || 'unknown',
      action: 'issue_batch',
      after: { cancelled: true, issued: job.issued, holdout: job.holdout },
      at: new Date(),
      jobId: String(job._id),
    });
    return NextResponse.json(jobSnapshot(job.toObject() as unknown as Record<string, unknown>));
  }

  // Resolve scheme for locking (resume path carries only a jobId).
  let schemeId = body?.schemeId as string | undefined;
  let existingJob: Record<string, unknown> | null = null;
  if (body?.action === 'resume') {
    if (!body.jobId) return NextResponse.json({ error: 'jobId required' }, { status: 400 });
    existingJob = await SchemeIssueJob.findOne({ _id: body.jobId, orgId }).lean() as unknown as Record<string, unknown> | null;
    if (!existingJob) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    if (existingJob.status === 'completed' || existingJob.status === 'cancelled') {
      return NextResponse.json(jobSnapshot(existingJob), { status: 200 });
    }
    schemeId = String(existingJob.schemeId);
  }
  if (!schemeId) return NextResponse.json({ error: 'schemeId required' }, { status: 400 });

  const lockKey = `issue:${orgId}:${schemeId}`;
  const locked = await acquireLock(lockKey, 300_000, owner);
  if (!locked) {
    return NextResponse.json({ error: 'Job already running for this scheme' }, { status: 409 });
  }

  try {
    const scheme = await PromotionScheme.findOne({ _id: schemeId, orgId });
    if (!scheme) return NextResponse.json({ error: 'Scheme not found' }, { status: 404 });
    if (scheme.status !== 'active') {
      return NextResponse.json({ error: `Scheme must be active, current ${scheme.status}` }, { status: 400 });
    }
    if (scheme.limits.maxRedemptionsGlobal != null && scheme.counters.redeemed >= scheme.limits.maxRedemptionsGlobal) {
      return NextResponse.json({ error: 'Global cap already reached' }, { status: 400 });
    }

    const conn = (await dbConnect()).connection.db!;
    const db = conn as unknown as IssuanceDb;

    let jobId = body?.jobId as string | undefined;
    if (!existingJob) {
      const job = await SchemeIssueJob.create({
        orgId,
        schemeId: scheme._id,
        status: 'queued',
        totalEligible: 0,
        issued: 0,
        holdout: 0,
        failed: 0,
        startedBy: authCtx.userId,
        startedAt: new Date(),
        eligibilityVersion: eligibilityVersionOf(scheme.toObject()),
        checkpoint: { lastEmail: null, batches: [] },
      });
      jobId = String(job._id);
    }

    const maxBatches = typeof body?.maxBatches === 'number' ? body.maxBatches : undefined;
    const { result, job } = await runSlice(db, orgId, String(jobId), maxBatches, lockKey, owner);

    if (result.status === 'completed') {
      await PromotionAudit.create({
        orgId,
        schemeId: scheme._id,
        actorClerkId: authCtx.userId,
        actorEmail: authCtx.email || 'unknown',
        action: 'issue_batch',
        after: { issued: result.issued, holdout: result.holdout, totalEligible: result.totalEligible },
        at: new Date(),
        jobId: String(jobId),
      });
    }

    return NextResponse.json(
      job ? jobSnapshot(job) : { jobId, ...result },
      { status: 202 },
    );
  } catch (e: unknown) {
    console.error('issue failed', e instanceof Error ? e.name : 'UnknownError');
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Issue failed' }, { status: 500 });
  } finally {
    await releaseLock(lockKey, owner).catch(() => {});
  }
}
