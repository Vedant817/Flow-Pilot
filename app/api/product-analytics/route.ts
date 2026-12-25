import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/mongodb";
import { AuthorizationError, requireWorkspace } from "@/lib/auth";
import { getProductAnalyticsReadModel } from "@/lib/analytics/read-models";
import type { ReadModelCompleteness } from "@/lib/analytics/read-models";

interface ProductAnalytics {
    currency: 'INR';
    basis: 'booked_gross_snapshot';
    coverage: {
        orders: number;
        verifiedOrders: number;
        unverifiedOrders: number;
        canceledOrders: number;
        unverifiedLines: number;
    };
    completeness: ReadModelCompleteness;
    productSales: {
        labels: string[];
        datasets: Array<{
            label: string;
            data: number[];
            backgroundColor: string;
        }>;
    };
    revenuePerDay: {
        dates: string[];
        revenues: number[];
    };
}

export async function GET(request: NextRequest) {
    try {
        const authCtx = await requireWorkspace();
        const conn = await dbConnect();

        const url = new URL(request.url);
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30') || 30));
        const sinceStr = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

        // Materialized rollup read model + server-side coverage aggregation.
        // No order documents are transferred into this process.
        const readModel = await getProductAnalyticsReadModel(conn.connection.db!, authCtx.orgId, { since: sinceStr });
        const coverage = readModel.coverage;

        if (!coverage.orders) {
            return NextResponse.json({
                currency: 'INR',
                basis: 'booked_gross_snapshot',
                coverage,
                completeness: readModel.completeness,
                productSales: { labels: [], datasets: [] },
                revenuePerDay: { dates: [], revenues: [] }
            });
        }

        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(endDate.getDate() - days);

        const productSales = generateProductSalesData(readModel.byProduct);
        const revenuePerDay = generateRevenuePerDay(readModel.byDate, startDate, endDate);

        const result: ProductAnalytics = {
            currency: 'INR',
            basis: 'booked_gross_snapshot',
            coverage,
            completeness: readModel.completeness,
            productSales,
            revenuePerDay,
        };

        return NextResponse.json(result);

    } catch (error) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error("Error in product analytics:", error instanceof Error ? error.name : 'UnknownError');
        return NextResponse.json({
            error: "Failed to generate product analytics",
        }, { status: 500 });
    }
}

function generateProductSalesData(byProduct: Map<string, { units: number; bookedMinor: number }>) {
    const sortedProducts = [...byProduct.entries()].sort(([, a], [, b]) => b.units - a.units);
    const topProducts = sortedProducts.slice(0, 10);
    const bottomProducts = sortedProducts.slice(-5).reverse();
    const allProductsForChart = [...topProducts, ...bottomProducts];

    const labels = allProductsForChart.map(([name]) => name.length > 20 ? name.substring(0, 17) + '...' : name);
    const salesData = allProductsForChart.map(([, v]) => v.units);
    const revenueData = allProductsForChart.map(([, v]) => v.bookedMinor / 100);

    return {
        labels,
        datasets: [
            {
                label: 'Units Sold',
                data: salesData,
                backgroundColor: 'rgba(59, 130, 246, 0.8)'
            },
            {
                label: 'Revenue (₹)',
                data: revenueData,
                backgroundColor: 'rgba(16, 185, 129, 0.8)'
            }
        ]
    };
}

function generateRevenuePerDay(
    byDate: Map<string, { bookedMinor: number }>,
    startDate: Date,
    endDate: Date,
) {
    const dateMap = new Map<string, number>();

    const currentDate = new Date(startDate);
    while (currentDate <= endDate) {
        const dateStr = currentDate.toISOString().split('T')[0];
        dateMap.set(dateStr, 0);
        currentDate.setDate(currentDate.getDate() + 1);
    }

    for (const [dateStr, row] of byDate) {
        const day = new Date(dateStr);
        if (day >= startDate && day <= endDate && dateMap.has(dateStr)) {
          dateMap.set(dateStr, row.bookedMinor / 100);
        }
    }

    const sortedEntries = Array.from(dateMap.entries()).sort(([a], [b]) => a.localeCompare(b));

    return {
        dates: sortedEntries.map(([date]) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
        revenues: sortedEntries.map(([, revenue]) => Math.round(revenue))
    };
}
