import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { ObjectId } from 'mongodb';
import { CursorError, cursorFromRow, decodeCursor, filterHash, parseLimit, withKeyset } from '@/lib/pagination/cursor';
import { buildPrefixClauses, searchKey } from '@/lib/search/prefix';

const SOURCE_ID = 'uci-online-retail-352';
const MAX_PAGE_SIZE = 100;

export async function GET(request: NextRequest) {
  try {
    await requireCapability('tenant.network.read');
    const params = request.nextUrl.searchParams;
    const limit = parseLimit(params.get('limit'), { default: 25, max: MAX_PAGE_SIZE });
    const risk = params.get('risk');
    const country = params.get('country');
    const q = params.get('q')?.trim();
    const sortKey = ['revenue', 'riskScore', 'outstanding', 'lastOrder'].includes(params.get('sort') ?? '')
      ? params.get('sort')!
      : 'revenue';

    const filter: Record<string, unknown> = { sourceId: SOURCE_ID };
    if (risk && ['low', 'medium', 'high', 'critical'].includes(risk)) filter.riskLevel = risk;
    if (country) filter.country = country;
    if (q) {
      const clauses = buildPrefixClauses([
        { field: 'nameKey', prefix: searchKey(q) },
        { field: 'dealerCodeKey', prefix: searchKey(q) },
        { field: 'customerIdKey', prefix: searchKey(q) },
      ]);
      if (clauses.length) filter.$or = clauses;
      else filter._id = { $in: [] };
    }

    const sort = [{
      field: sortKey,
      dir: -1 as const,
      type: sortKey === 'lastOrder' ? 'date' as const : 'number' as const,
    }];
    const hash = filterHash({ filter, sort });
    const cursor = decodeCursor(params.get('cursor'), hash);
    const pageFilter = withKeyset(filter, sort, cursor, -1, (id) => {
      if (!/^[a-fA-F0-9]{24}$/.test(id)) throw new Error('Invalid cursor id');
      return new ObjectId(id);
    });

    const conn = await dbConnect();
    const collection = conn.connection.db!.collection('demo_uci_dealers');
    const [dealersPlus, total, countries] = await Promise.all([
      collection.find(pageFilter, {
        projection: {
          dealerCode: 1,
          name: 1,
          customerId: 1,
          country: 1,
          territory: 1,
          orderCount: 1,
          revenue: 1,
          returnRate: 1,
          serviceLevel: 1,
          creditLimit: 1,
          outstanding: 1,
          overdue: 1,
          creditUtilization: 1,
          riskScore: 1,
          riskLevel: 1,
          status: 1,
          lastOrder: 1,
        },
        sort: { [sortKey]: -1, _id: -1 },
        limit: limit + 1,
      }).toArray(),
      collection.countDocuments(filter),
      collection.distinct('country', { sourceId: SOURCE_ID }),
    ]);

    const dealers = dealersPlus.slice(0, limit);
    const nextCursor = dealersPlus.length > limit && dealers.length
      ? cursorFromRow(dealers[dealers.length - 1] as Record<string, unknown>, sort, hash)
      : null;

    return NextResponse.json({
      data: dealers,
      filters: { countries: countries.sort() },
      pagination: { limit, total, nextCursor },
    });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof CursorError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Dealer search failed:', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Failed to load dealers' }, { status: 500 });
  }
}
