import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { PromotionScheme } from '@/models/PromotionScheme';
import { PromotionAudit } from '@/models/PromotionAudit';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { boundedString, readJsonObject, RequestValidationError } from '@/lib/validation/request';

/**
 * Reject a pending scheme back to draft with a mandatory reason.
 * Two-person rule mirrors approval: the creator cannot reject their own
 * submission either — a second approver decides.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let authCtx: Awaited<ReturnType<typeof requireCapability>>;
  try {
    authCtx = await requireCapability('tenant.promotions.approve');
  } catch (error) {
    const status = error instanceof AuthorizationError ? error.status : 401;
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Unauthorized' }, { status });
  }

  let reason: string;
  try {
    const body = await readJsonObject(req, { maxBytes: 4_096 });
    reason = boundedString(body.reason, 'reason', { required: true, min: 5, max: 500 });
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: 'A rejection reason of at least 5 characters is required' }, { status: 400 });
  }

  const { id } = await params;
  await dbConnect();
  const scheme = await PromotionScheme.findOne({ _id: id, orgId: authCtx.orgId });
  if (!scheme) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (scheme.status !== 'pending_approval') {
    return NextResponse.json({ error: `Can only reject from pending_approval, current ${scheme.status}` }, { status: 400 });
  }
  if (scheme.createdBy === authCtx.userId) {
    return NextResponse.json({ error: 'Rejecter must differ from creator (two-person rule)' }, { status: 400 });
  }

  const before = scheme.status;
  scheme.status = 'draft';
  scheme.rejectedBy = authCtx.userId;
  scheme.rejectedAt = new Date();
  scheme.rejectionReason = reason;
  scheme.version = (scheme.version || 0) + 1;
  scheme.updatedBy = authCtx.userId;
  await scheme.save();

  await PromotionAudit.create({
    orgId: scheme.orgId,
    schemeId: scheme._id,
    actorClerkId: authCtx.userId,
    actorEmail: authCtx.email || 'unknown',
    action: 'reject',
    before: { status: before },
    after: { status: scheme.status, reason },
    at: new Date(),
  });

  return NextResponse.json({ scheme: { ...scheme.toObject(), _id: String(scheme._id) } });
}
