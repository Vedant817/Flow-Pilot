import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { isRecommendationsActive } from '@/lib/scoreboard/rank';
import { buildReasonLine } from '@/lib/scoreboard/reason';
import { buildAdminProductUrl } from '@/lib/shopify/deep-links';
import type { ScoreboardLane, SyncHealth } from '@/types/tenant';

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ inventoryId: string }> },
) {
  try {
    const ctx = await requireCapability('tenant.scoreboard.read');
    const { inventoryId } = await params;
    if (!ObjectId.isValid(inventoryId)) {
      return NextResponse.json({ error: 'Inventory item not found' }, { status: 404 });
    }

    const conn = await dbConnect();
    const db = conn.connection.db!;
    const doc = await db.collection('flowpoint_inventory').findOne({
      _id: new ObjectId(inventoryId),
      orgId: ctx.orgId,
    });
    if (!doc) {
      return NextResponse.json({ error: 'Inventory item not found' }, { status: 404 });
    }

    const billing = await db.collection('org_billing').findOne({ orgId: ctx.orgId });
    const isPro = billing?.plan === 'pro' && (billing.status === 'active' || billing.status === undefined);
    const connection = await db
      .collection('shop_connections')
      .findOne({ orgId: ctx.orgId, status: 'active' });
    const lastSyncAt = connection?.lastSyncAt as Date | undefined;
    const freshnessMinutes = lastSyncAt
      ? Math.max(0, Math.floor((Date.now() - new Date(lastSyncAt).getTime()) / 60_000))
      : 86_400;
    const recommendationsActive = isRecommendationsActive(
      ((connection?.lastSyncStatus as SyncHealth) ?? 'never'),
      freshnessMinutes,
    );

    const lane = doc.lane as ScoreboardLane;
    const costSource = doc.costSource as 'shopify' | 'csv' | 'missing';
    const snoozed = Boolean(doc.snoozedUntil && new Date(doc.snoozedUntil) > new Date());
    const row: Record<string, unknown> = {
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
      turnoverRatio: doc.turnoverRatio,
      demandTrend: doc.demandTrend,
      seasonalPattern: doc.seasonalPattern,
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
      snoozedUntil: doc.snoozedUntil ?? null,
      snoozeReason: doc.snoozeReason ?? null,
      actBlockedReason: !recommendationsActive
        ? 'stale_data'
        : costSource === 'missing'
          ? 'missing_cost'
          : snoozed
            ? 'snoozed'
            : null,
    };
    if (isPro) {
      row.adminDeepLink = buildAdminProductUrl(
        String(doc.shopDomain ?? connection?.shopDomain ?? ''),
        String(doc.shopifyProductId ?? ''),
      );
    }

    return NextResponse.json({
      plan: isPro ? 'pro' : 'free',
      recommendationsActive,
      freshnessMinutes,
      row,
    });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('GET /api/scoreboard/[inventoryId] failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Failed to load item' }, { status: 500 });
  }
}
