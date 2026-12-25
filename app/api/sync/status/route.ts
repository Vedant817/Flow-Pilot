import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { computeFreshnessColor, isRecommendationsActive } from '@/lib/scoreboard/rank';
import type { SyncHealth } from '@/types/tenant';

export async function GET(_req: NextRequest) {
  void _req;
  try {
    const ctx = await requireCapability('tenant.sync.read');
    const conn = await dbConnect();
    const db = conn.connection.db!;

    const connection = await db
      .collection('shop_connections')
      .findOne({ orgId: ctx.orgId, status: 'active' });

    if (!connection) {
      return NextResponse.json({
        orgId: ctx.orgId,
        shopDomain: null,
        status: 'never',
        lastSyncAt: null,
        freshnessMinutes: null,
        freshnessColor: 'red',
        recommendationsActive: false,
        productCount: 0,
        inventoryCount: 0,
        connected: false,
      });
    }

    const lastSyncAt = connection.lastSyncAt as Date | undefined;
    const freshnessMinutes = lastSyncAt
      ? Math.max(0, Math.floor((Date.now() - new Date(lastSyncAt).getTime()) / 60_000))
      : 86_400;
    const syncHealth = (connection.lastSyncStatus as SyncHealth) ?? 'never';

    const [productIds, inventoryCount] = await Promise.all([
      db.collection('flowpoint_inventory').distinct('shopifyProductId', { orgId: ctx.orgId }),
      db.collection('flowpoint_inventory').countDocuments({ orgId: ctx.orgId }),
    ]);
    const productCount = productIds.length;

    return NextResponse.json({
      orgId: ctx.orgId,
      shopDomain: connection.shopDomain,
      status: syncHealth,
      lastSyncAt: lastSyncAt ?? null,
      freshnessMinutes,
      freshnessColor: computeFreshnessColor(freshnessMinutes),
      recommendationsActive: isRecommendationsActive(syncHealth, freshnessMinutes),
      productCount,
      inventoryCount,
      connected: true,
    });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('GET /api/sync/status failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Failed to load sync status' }, { status: 500 });
  }
}
