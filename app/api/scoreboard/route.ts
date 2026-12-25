import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { SCOREBOARD } from '@/lib/scoreboard/constants';
import { computeFreshnessColor, isRecommendationsActive } from '@/lib/scoreboard/rank';
import { buildReasonLine } from '@/lib/scoreboard/reason';
import { decodeCursor, encodeCursor } from '@/lib/scoreboard/pagination';
import { buildAdminProductUrl } from '@/lib/shopify/deep-links';
import type { ScoreboardLane, SyncHealth } from '@/types/tenant';
import { captureEvent } from '@/lib/analytics/posthog';

const VALID_LANES = new Set(['A_PROTECT', 'C_KILL', 'B_WATCH', 'ALL']);

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireCapability('tenant.scoreboard.read');
    const conn = await dbConnect();
    const db = conn.connection.db!;

    const billing = await db
      .collection('org_billing')
      .findOne({ orgId: ctx.orgId });
    const isPro =
      billing?.plan === 'pro' &&
      (billing.status === 'active' || billing.status === undefined);

    const connection = await db
      .collection('shop_connections')
      .findOne({ orgId: ctx.orgId, status: 'active' });
    const lastSyncAt = connection?.lastSyncAt as Date | undefined;
    const freshnessMinutes = lastSyncAt
      ? Math.max(0, Math.floor((Date.now() - new Date(lastSyncAt).getTime()) / 60_000))
      : 86_400;
    const syncHealth: SyncHealth = (connection?.lastSyncStatus as SyncHealth) ?? 'never';
    const recommendationsActive = isRecommendationsActive(syncHealth, freshnessMinutes);

    const laneFilter = req.nextUrl.searchParams.get('lane');
    const requestedLane = laneFilter && VALID_LANES.has(laneFilter) ? laneFilter : 'ALL';

    const filter: Record<string, unknown> = { orgId: ctx.orgId };
    if (requestedLane !== 'ALL') filter.lane = requestedLane;
    if (!isPro) {
      // Free users never see B_WATCH.
      filter.lane = requestedLane === 'B_WATCH'
        ? { $in: [] }
        : { $in: ['A_PROTECT', 'C_KILL'] };
    }

    const cursorValue = decodeCursor(req.nextUrl.searchParams.get('cursor'));
    if (cursorValue) {
      try {
        const objectId = new ObjectId(cursorValue.id);
        filter.$or = [
          { rankScore: { $lt: cursorValue.rankScore } },
          { rankScore: cursorValue.rankScore, _id: { $lt: objectId } },
        ];
      } catch {
        // A malformed cursor id simply starts from the first page.
      }
    }

    const rawLimit = Number(req.nextUrl.searchParams.get('limit') ?? 50);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(SCOREBOARD.PRO_ROW_HARD_LIMIT, Math.max(1, Math.floor(rawLimit)))
      : 50;
    const pageLimit = isPro ? limit : Math.min(limit, SCOREBOARD.FREE_ROW_LIMIT);

    const docs = await db
      .collection('flowpoint_inventory')
      .find(filter)
      .sort({ rankScore: -1, _id: -1 })
      .limit(pageLimit + 1)
      .toArray();
    const hasMore = docs.length > pageLimit;
    const page = hasMore ? docs.slice(0, pageLimit) : docs;

    const rows = page.map((doc) => {
      const lane = doc.lane as ScoreboardLane;
      const costSource = doc.costSource as 'shopify' | 'csv' | 'missing';
      const snoozed = Boolean(doc.snoozedUntil && new Date(doc.snoozedUntil) > new Date());
      const actBlockedReason = !recommendationsActive
        ? 'stale_data'
        : costSource === 'missing'
          ? 'missing_cost'
          : snoozed
            ? 'snoozed'
            : null;
      const base = {
        inventoryId: String(doc._id),
        title: doc.title,
        sku: doc.sku ?? null,
        lane,
        abcClass: doc.abcClass,
        quantityOnHand: doc.quantityOnHand,
        priceInr: doc.priceInr,
        unitCostInr: doc.unitCostInr ?? null,
        costSource,
        inrAtRisk: doc.inrAtRisk ?? null,
        ageDays: doc.ageDays,
        velocityScore: doc.velocityScore,
        daysOfCover: doc.daysOfCover ?? null,
        reasonLine: buildReasonLine({
          lane,
          costSource,
          ageDays: doc.ageDays,
          velocityScore: doc.velocityScore,
          daysOfCover: doc.daysOfCover ?? null,
          inrAtRisk: doc.inrAtRisk ?? null,
        }),
        rankScore: doc.rankScore,
        actBlockedReason,
      };
      if (!isPro) return base;
      return {
        ...base,
        adminDeepLink: buildAdminProductUrl(
          String(doc.shopDomain ?? connection?.shopDomain ?? ''),
          String(doc.shopifyProductId ?? '')
        ),
      };
    });

    const totalsAggregate = await db
      .collection('flowpoint_inventory')
      .aggregate([
        { $match: { orgId: ctx.orgId } },
        {
          $group: {
            _id: null,
            protect: {
              $sum: {
                $cond: [
                  { $eq: ['$lane', 'A_PROTECT'] },
                  { $ifNull: ['$inrAtRisk', 0] },
                  0,
                ],
              },
            },
            kill: {
              $sum: {
                $cond: [
                  { $eq: ['$lane', 'C_KILL'] },
                  { $ifNull: ['$inrAtRisk', 0] },
                  0,
                ],
              },
            },
            missing: {
              $sum: { $cond: [{ $eq: ['$costSource', 'missing'] }, 1, 0] },
            },
          },
        },
      ])
      .toArray();
    const totals = totalsAggregate[0] ?? { protect: 0, kill: 0, missing: 0 };

    const last = page.at(-1);
    const nextCursor =
      hasMore && last
        ? encodeCursor({ rankScore: last.rankScore, id: String(last._id) })
        : null;

    await captureEvent('scoreboard_viewed', ctx.orgId, {
      recommendationsActive,
      lane: requestedLane,
      plan: isPro ? 'pro' : 'free',
    }).catch(() => undefined);

    return NextResponse.json({
      plan: isPro ? 'pro' : 'free',
      recommendationsActive,
      freshnessMinutes,
      freshnessColor: computeFreshnessColor(freshnessMinutes),
      totals: {
        inrAtRiskProtect: totals.protect ?? 0,
        inrAtRiskKill: totals.kill ?? 0,
        missingCostCount: totals.missing ?? 0,
      },
      rows,
      nextCursor,
    });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('GET /api/scoreboard failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Failed to load scoreboard' }, { status: 500 });
  }
}
