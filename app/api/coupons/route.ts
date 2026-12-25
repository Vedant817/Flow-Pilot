import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { Coupon } from '@/models/Coupon';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { CursorError, cursorFromRow, decodeCursor, filterHash, parseLimit, withKeyset } from '@/lib/pagination/cursor';

const MAX_PAGE_SIZE = 50;

function mask(email: string): string {
  const [u, d] = email.split('@');
  if (!d) return '***';
  return `${u[0]}***@${d}`;
}

export async function GET(req: NextRequest) {
  try {
    const authCtx = await requireCapability('tenant.promotions.write');
    await dbConnect();
    const sp = req.nextUrl.searchParams;
    const email = sp.get('email')?.toLowerCase().trim();
    const status = sp.get('status');
    const code = sp.get('code')?.toUpperCase().trim();
    const limit = parseLimit(sp.get('limit'), { default: 25, max: MAX_PAGE_SIZE });
    let reveal = sp.get('reveal') === '1';
    const isFinance = authCtx.role === 'admin' || authCtx.role === 'finance';
    if (reveal && !isFinance) reveal = false;

    const filter: Record<string, unknown> = { orgId: authCtx.orgId };
    if (email) filter.emailNormalized = email;
    if (status) filter.status = status;
    if (code) filter.code = code;

    const sort = [{ field: 'issuedAt', dir: -1 as const, type: 'date' as const }];
    const hash = filterHash({ filter, sort });
    const cursor = decodeCursor(sp.get('cursor'), hash);
    const pageFilter = withKeyset(filter, sort, cursor, -1);

    const [couponsPlus, total] = await Promise.all([
      Coupon.find(pageFilter).sort({ issuedAt: -1, _id: -1 }).limit(limit + 1).lean(),
      Coupon.countDocuments(filter),
    ]);
    const coupons = couponsPlus.slice(0, limit);
    const nextCursor = couponsPlus.length > limit && coupons.length
      ? cursorFromRow(coupons[coupons.length - 1] as unknown as Record<string, unknown>, sort, hash)
      : null;

    const data = coupons.map((c) => {
      const masked = !reveal;
      const safeCoupon = { ...c };
      delete (safeCoupon as { emailNormalized?: unknown }).emailNormalized;
      return {
        ...safeCoupon,
        _id: String(c._id),
        email: masked ? mask(c.email) : c.email,
      };
    });

    return NextResponse.json({ data, pagination: { limit, total, nextCursor } });
  } catch (e) {
    if (e instanceof AuthorizationError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    if (e instanceof CursorError) {
      return NextResponse.json({ error: e.message }, { status: e.status });
    }
    console.error('GET /api/coupons failed', e instanceof Error ? e.name : 'UnknownError');
    return NextResponse.json({ error: 'Failed' }, { status: 500 });
  }
}
