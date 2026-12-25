import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { PromotionScheme } from '@/models/PromotionScheme';
import { PromotionAudit } from '@/models/PromotionAudit';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { readJsonObject, RequestValidationError } from '@/lib/validation/request';
import { CursorError, cursorFromRow, decodeCursor, filterHash, parseLimit, withKeyset } from '@/lib/pagination/cursor';
import { rateLimitAsync } from '@/lib/rate-limit';

const MAX_PAGE_SIZE = 100;

export async function GET(request: NextRequest) {
  try {
    const authCtx = await requireCapability('tenant.promotions.read');
    await dbConnect();
    const sp = request.nextUrl.searchParams;
    const limit = parseLimit(sp.get('limit'), { default: 25, max: MAX_PAGE_SIZE });
    const status = sp.get('status');
    const cohort = sp.get('cohort');
    const q = sp.get('q')?.trim();

    const filter: Record<string, unknown> = { orgId: authCtx.orgId };
    if (status) filter.status = status;
    if (cohort) filter['eligibility.cohorts'] = cohort;
    if (q) {
      const rx = new RegExp(q.slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ code: rx }, { title: rx }];
    }

    const sort = [
      { field: 'limits.validUntil', dir: -1 as const, type: 'date' as const },
      { field: 'priority', dir: -1 as const, type: 'number' as const },
    ];
    const hash = filterHash({ filter, sort });
    const cursor = decodeCursor(sp.get('cursor'), hash);
    const pageFilter = withKeyset(filter, sort, cursor, -1);

    const [schemesPlus, total] = await Promise.all([
      PromotionScheme.find(pageFilter)
        .sort({ 'limits.validUntil': -1, priority: -1, _id: -1 })
        .limit(limit + 1)
        .lean(),
      PromotionScheme.countDocuments(filter),
    ]);
    const schemes = schemesPlus.slice(0, limit);
    const nextCursor = schemesPlus.length > limit && schemes.length
      ? cursorFromRow(schemes[schemes.length - 1] as unknown as Record<string, unknown>, sort, hash)
      : null;

    return NextResponse.json({
      data: schemes.map((s) => ({ ...s, _id: String(s._id) })),
      pagination: { limit, total, nextCursor },
    });
  } catch (e) {
    if (e instanceof AuthorizationError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    if (e instanceof CursorError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    console.error('GET /api/schemes failed', e instanceof Error ? e.name : 'UnknownError');
    return NextResponse.json({ error: 'Failed to fetch schemes' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const limited = await rateLimitAsync(req, { windowMs: 60_000, max: 10, keyPrefix: 'schemes_post' });
  if (!limited.ok) {
    return NextResponse.json({ error: 'Rate limit exceeded' }, { status: 429, headers: { 'Retry-After': String(limited.retryAfterSec) } });
  }
  let authCtx: Awaited<ReturnType<typeof requireCapability>>;
  try {
    authCtx = await requireCapability('tenant.promotions.write');
  } catch (e: unknown) {
    const status = e instanceof AuthorizationError ? e.status : 401;
    const message = e instanceof Error ? e.message : 'Unauthorized';
    return NextResponse.json({ error: message || 'Unauthorized' }, { status });
  }

  try {
    const body = await readJsonObject(req, { maxBytes: 65_536 });
    const {
      code, title, description,
      benefitType, benefitValueMinor, maxDiscountMinor, currency,
      applicableProducts, applicableCategories, minimumOrderValueMinor, setupFeeMinor,
      mode, priority, stackable, maxSchemesPerCustomer, exclusiveGroup, holdoutPercent,
      eligibility, limits,
    } = body;

    if (!code || !title || !benefitType || benefitValueMinor == null || !eligibility || !limits) {
      return NextResponse.json({ error: 'code, title, benefitType, benefitValueMinor, eligibility, limits are required' }, { status: 400 });
    }
    const codeNorm = String(code).toUpperCase().trim();
    if (!/^[A-Z0-9_-]{3,30}$/.test(codeNorm)) {
      return NextResponse.json({ error: 'code must be 3-30 chars A-Z 0-9 _ -' }, { status: 400 });
    }
    if (benefitType === 'percent' && (benefitValueMinor < 0 || benefitValueMinor > 10000)) {
      return NextResponse.json({ error: 'percent benefitValueMinor must be 0-10000 (basis points)' }, { status: 400 });
    }
    if (holdoutPercent != null && (holdoutPercent < 0 || holdoutPercent > 15)) {
      return NextResponse.json({ error: 'holdoutPercent must be 0-15' }, { status: 400 });
    }
    const validFrom = limits.validFrom ? new Date(limits.validFrom) : null;
    const validUntil = limits.validUntil ? new Date(limits.validUntil) : null;
    if (!validFrom || !validUntil || isNaN(validFrom.getTime()) || isNaN(validUntil.getTime()) || validFrom >= validUntil) {
      return NextResponse.json({ error: 'validFrom must be before validUntil and valid dates' }, { status: 400 });
    }
    if (benefitType === 'free_setup' && setupFeeMinor == null && benefitValueMinor === 0) {
      // allow, but we need setupFeeMinor for capping; store 0
    }
    // Estimated liability guard: if percent/fixed without global cap and liability >10L block creation for non-finance (simplified: require maxRedemptionsGlobal if holdoutPercent)
    // For MVP we just warn; enforcement in preview gate.

    await dbConnect();

    const exists = await PromotionScheme.findOne({ orgId: authCtx.orgId, code: codeNorm }).lean();
    if (exists) return NextResponse.json({ error: 'code already exists' }, { status: 409 });

    const scheme = await PromotionScheme.create({
      orgId: authCtx.orgId,
      code: codeNorm,
      title: String(title).slice(0, 120),
      description: String(description || '').slice(0, 500),
      benefitType,
      benefitValueMinor: Number(benefitValueMinor),
      maxDiscountMinor: maxDiscountMinor != null ? Number(maxDiscountMinor) : undefined,
      currency: currency || 'INR',
      applicableProducts,
      applicableCategories,
      minimumOrderValueMinor: minimumOrderValueMinor != null ? Number(minimumOrderValueMinor) : undefined,
      setupFeeMinor: setupFeeMinor != null ? Number(setupFeeMinor) : undefined,
      mode: mode || 'code',
      priority: priority != null ? Number(priority) : 0,
      stackable: !!stackable,
      maxSchemesPerCustomer: maxSchemesPerCustomer != null ? Number(maxSchemesPerCustomer) : 2,
      exclusiveGroup: exclusiveGroup ? String(exclusiveGroup).trim() : undefined,
      holdoutPercent: holdoutPercent != null ? Number(holdoutPercent) : 10,
      eligibility: {
        cohorts: eligibility.cohorts,
        operator: eligibility.operator || 'OR',
        minOrders: Math.max(4, Number(eligibility.minOrders) || 4),
        minTenureDays: Number(eligibility.minTenureDays) || 180,
        maxRecencyDays: Number(eligibility.maxRecencyDays ?? 90),
        excludeEstimated: eligibility.excludeEstimated !== false,
        cadence: eligibility.cadence ? {
          preset: eligibility.cadence.preset || 'strict',
          maxCv: Number(eligibility.cadence.maxCv ?? 0.35),
          maxMadRatio: Number(eligibility.cadence.maxMadRatio ?? 0.25),
          expectedIntervalDays: eligibility.cadence.expectedIntervalDays ? Number(eligibility.cadence.expectedIntervalDays) : undefined,
          toleranceMultiplier: Number(eligibility.cadence.toleranceMultiplier ?? 1.5),
          medianIntervalMin: Number(eligibility.cadence.medianIntervalMin ?? 7),
          medianIntervalMax: Number(eligibility.cadence.medianIntervalMax ?? 60),
        } : {
          preset: 'strict',
          maxCv: 0.35,
          maxMadRatio: 0.25,
          toleranceMultiplier: 1.5,
          medianIntervalMin: 7,
          medianIntervalMax: 60,
        },
        rfmSegments: eligibility.rfmSegments,
        minMonetaryUnits: eligibility.minMonetaryUnits != null ? Number(eligibility.minMonetaryUnits) : undefined,
        minMonetaryValueMinor: eligibility.minMonetaryValueMinor != null ? Number(eligibility.minMonetaryValueMinor) : undefined,
        monetaryMode: eligibility.monetaryMode || 'value',
      },
      limits: {
        maxRedemptionsGlobal: limits.maxRedemptionsGlobal != null ? Number(limits.maxRedemptionsGlobal) : undefined,
        maxRedemptionsPerCustomer: Number(limits.maxRedemptionsPerCustomer ?? 1),
        validFrom,
        validUntil,
      },
      counters: { issued: 0, redeemed: 0, holdout: 0 },
      status: 'draft',
      version: 0,
      createdBy: authCtx.userId,
      createdByEmail: authCtx.email || 'unknown',
    });

    await PromotionAudit.create({
      orgId: authCtx.orgId,
      schemeId: scheme._id,
      actorClerkId: authCtx.userId,
      actorEmail: authCtx.email || 'unknown',
      action: 'create',
      after: scheme.toObject(),
      at: new Date(),
      ip: req.headers.get('x-forwarded-for')?.split(',')[0]?.trim(),
    });

    return NextResponse.json({ scheme: { ...scheme.toObject(), _id: String(scheme._id) } }, { status: 201 });
  } catch (e: unknown) {
    if (e instanceof RequestValidationError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error('POST /api/schemes failed', e instanceof Error ? e.name : 'UnknownError');
    if ((e as { code?: unknown } | null)?.code === 11000) return NextResponse.json({ error: 'code already exists' }, { status: 409 });
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Failed to create scheme' }, { status: 500 });
  }
}
