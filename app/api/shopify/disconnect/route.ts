import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { revokeShopConnection, type ShopifyDb } from '@/lib/shopify/connection';

export async function POST(_req: NextRequest) {
  void _req;
  try {
    const ctx = await requireCapability('admin.shopify.connect');
    const conn = await dbConnect();
    const db = conn.connection.db! as unknown as ShopifyDb;
    const active = await db.collection('shop_connections').findOne({
      orgId: ctx.orgId,
      status: 'active',
    });
    if (!active?.shopDomain) {
      return NextResponse.json({ error: 'No Shopify shop is connected' }, { status: 404 });
    }
    await revokeShopConnection(db, String(active.shopDomain));
    return NextResponse.json({ disconnected: true, shopDomain: active.shopDomain });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('POST /api/shopify/disconnect failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Disconnect failed' }, { status: 500 });
  }
}
