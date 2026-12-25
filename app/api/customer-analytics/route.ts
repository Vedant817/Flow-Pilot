import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/mongodb";
import { AuthorizationError, requireCapability } from "@/lib/auth";

interface CustomerAnalytics {
    currency: 'INR';
    basis: 'booked_gross_snapshot';
    coverage: { orders: number; verifiedOrders: number; unverifiedOrders: number; canceledOrders: number };
    completeness: { complete: true; scannedOrders: number; windowDays: number; source: 'orders' };
    orderTrends: {
        dates: string[];
        counts: number[];
    };
    frequentCustomers: {
        names: string[];
        counts: number[];
    };
    topSpenders: {
        names: string[];
        amounts: number[];
    };
}

const MAX_SAFE_INTEGER = 9_007_199_254_740_991;

/** Mirrors `Number.isSafeInteger(v) && v >= 0` from lib/analytics/money.ts. */
function safeNonNegativeInteger(field: string): Record<string, unknown> {
    return {
        $cond: [
            { $isNumber: field },
            {
                $and: [
                    { $gte: [field, 0] },
                    { $lte: [field, MAX_SAFE_INTEGER] },
                    { $eq: [{ $trunc: field }, field] },
                ],
            },
            false,
        ],
    };
}

const bookedVerified: Record<string, unknown> = {
    $and: [
        { $eq: [{ $type: '$pricing' }, 'object'] },
        { $in: [{ $ifNull: ['$pricing.currency', null] }, [null, 'INR']] },
        safeNonNegativeInteger('$pricing.finalMinor'),
    ],
};

/** finalMinor + (valid discountMinor or 0); only evaluated for verified rows. */
const bookedMinor: Record<string, unknown> = {
    $add: [
        '$pricing.finalMinor',
        { $cond: [safeNonNegativeInteger('$pricing.discountMinor'), '$pricing.discountMinor', 0] },
    ],
};

const customerName: Record<string, unknown> = {
    $cond: [
        {
            $or: [
                { $eq: [{ $type: '$name' }, 'missing'] },
                { $eq: ['$name', null] },
                { $eq: ['$name', ''] },
            ],
        },
        'Unknown',
        '$name',
    ],
};

export async function GET(request: NextRequest) {
    try {
        const authCtx = await requireCapability('tenant.analytics.read');
        const conn = await dbConnect();

        const url = new URL(request.url);
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30') || 30));
        const sinceStr = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

        // Server-side aggregation over the indexed date window. The response
        // is bounded regardless of match count: one coverage row, at most
        // days+1 trend buckets, and top-10 customer lists. No order
        // documents are transferred into this process.
        const [faceted] = await conn.connection.db!.collection('orders').aggregate<{
            coverage: Array<{ orders: number; verifiedOrders: number; canceledOrders: number }>;
            trends: Array<{ _id: unknown; count: number }>;
            frequentCustomers: Array<{ _id: string; count: number }>;
            topSpenders: Array<{ _id: string; bookedMinor: number }>;
        }>([
            { $match: { orgId: authCtx.orgId, date: { $gte: sinceStr } } },
            {
                $facet: {
                    coverage: [{
                        $group: {
                            _id: null,
                            orders: { $sum: 1 },
                            verifiedOrders: {
                                $sum: {
                                    $cond: [
                                        { $and: [{ $ne: ['$status', 'canceled'] }, bookedVerified] },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            canceledOrders: {
                                $sum: { $cond: [{ $eq: ['$status', 'canceled'] }, 1, 0] },
                            },
                        },
                    }],
                    trends: [
                        { $group: { _id: '$date', count: { $sum: 1 } } },
                        { $sort: { _id: 1 } },
                    ],
                    frequentCustomers: [
                        { $group: { _id: customerName, count: { $sum: 1 } } },
                        { $sort: { count: -1, _id: 1 } },
                        { $limit: 10 },
                    ],
                    topSpenders: [
                        { $match: { $and: [{ $ne: ['$status', 'canceled'] }, bookedVerified] } },
                        { $group: { _id: customerName, bookedMinor: { $sum: bookedMinor } } },
                        { $sort: { bookedMinor: -1, _id: 1 } },
                        { $limit: 10 },
                    ],
                },
            },
        ], { allowDiskUse: true }).toArray();

        const coverageRow = faceted?.coverage?.[0] ?? { orders: 0, verifiedOrders: 0, canceledOrders: 0 };
        const coverage = {
            orders: coverageRow.orders,
            verifiedOrders: coverageRow.verifiedOrders,
            unverifiedOrders: coverageRow.orders - coverageRow.verifiedOrders - coverageRow.canceledOrders,
            canceledOrders: coverageRow.canceledOrders,
        };
        const completeness = {
            complete: true as const,
            scannedOrders: coverage.orders,
            windowDays: days,
            source: 'orders' as const,
        };

        if (!coverage.orders) {
            return NextResponse.json({
                currency: 'INR',
                basis: 'booked_gross_snapshot',
                coverage,
                completeness,
                orderTrends: { dates: [], counts: [] },
                frequentCustomers: { names: [], counts: [] },
                topSpenders: { names: [], amounts: [] },
            } satisfies CustomerAnalytics);
        }

        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(endDate.getDate() - days);

        const result: CustomerAnalytics = {
            currency: 'INR',
            basis: 'booked_gross_snapshot',
            coverage,
            completeness,
            orderTrends: generateOrderTrends(faceted.trends ?? [], startDate, endDate),
            frequentCustomers: {
                names: (faceted.frequentCustomers ?? []).map((row) => row._id),
                counts: (faceted.frequentCustomers ?? []).map((row) => row.count),
            },
            topSpenders: {
                names: (faceted.topSpenders ?? []).map((row) => row._id),
                amounts: (faceted.topSpenders ?? []).map((row) => Math.round(row.bookedMinor / 100)),
            },
        };

        return NextResponse.json(result);

    } catch (error) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error("Error in customer analytics:", error instanceof Error ? error.name : 'UnknownError');
        return NextResponse.json({
            error: "Failed to generate customer analytics",
        }, { status: 500 });
    }
}

function generateOrderTrends(
    trendRows: Array<{ _id: unknown; count: number }>,
    startDate: Date,
    endDate: Date,
) {
    const dateMap = new Map<string, number>();

    // Initialize all dates in range with 0 (preserves the prior contract).
    const currentDate = new Date(startDate);
    while (currentDate <= endDate) {
        const dateStr = currentDate.toISOString().split('T')[0];
        dateMap.set(dateStr, 0);
        currentDate.setDate(currentDate.getDate() + 1);
    }

    for (const row of trendRows) {
        if (typeof row._id !== 'string') continue;
        const orderDate = new Date(row._id);
        if (orderDate >= startDate && orderDate <= endDate) {
            const dateStr = orderDate.toISOString().split('T')[0];
            dateMap.set(dateStr, (dateMap.get(dateStr) || 0) + row.count);
        }
    }

    const sortedEntries = Array.from(dateMap.entries()).sort(([a], [b]) => a.localeCompare(b));

    return {
        dates: sortedEntries.map(([date]) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
        counts: sortedEntries.map(([, count]) => count),
    };
}
