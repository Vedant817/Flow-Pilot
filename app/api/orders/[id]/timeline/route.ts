import mongoose from 'mongoose';
import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { CursorError, cursorFromRow, decodeCursor, filterHash, parseLimit, withKeyset } from '@/lib/pagination/cursor';
import dbConnect from '@/lib/mongodb';
import { Order } from '@/models/Order';
import { OrderEvent } from '@/models/OrderEvent';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireCapability('tenant.orders.read');
    const { id } = await context.params;
    if (!mongoose.isValidObjectId(id)) {
      return NextResponse.json({ error: 'Invalid order ID' }, { status: 400 });
    }
    await dbConnect();
    if (!(await Order.exists({ _id: id, orgId: auth.orgId }))) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    const limit = parseLimit(request.nextUrl.searchParams.get('limit'), { default: 100, max: 100 });
    const baseFilter = { orgId: auth.orgId, orderId: id };
    const sort = [{ field: 'at', dir: 1 as const, type: 'date' as const }];
    const hash = filterHash({ filter: baseFilter, sort });
    const cursor = decodeCursor(request.nextUrl.searchParams.get('cursor'), hash);
    const pageFilter = withKeyset(baseFilter, sort, cursor, 1);
    const eventsPlus = await OrderEvent.find(pageFilter)
      .sort({ at: 1, _id: 1 })
      .limit(limit + 1)
      .lean();
    const events = eventsPlus.slice(0, limit);
    const nextCursor = eventsPlus.length > limit && events.length
      ? cursorFromRow(events[events.length - 1] as unknown as Record<string, unknown>, sort, hash)
      : null;
    return NextResponse.json(
      { data: events, nextCursor },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof CursorError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: 'Failed to load order timeline' }, { status: 500 });
  }
}
