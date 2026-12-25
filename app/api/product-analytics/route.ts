// Define interfaces for lean documents
interface OrderLean {
    _id: unknown;
    date: string;
    name: string;
    email: string;
    status?: string;
    pricing?: { finalMinor?: number; discountMinor?: number; currency?: string };
    products?: Array<{ name: string; quantity: number; lineValueMinor?: number }>;
}

interface InventoryLean {
    _id: unknown;
    name: string;
    category: string;
    quantity: number;
    price: number;
    stock_alert_level: number;
}

import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/mongodb";
import { Order } from "@/models/Order";
import { AuthorizationError, requireWorkspace } from "@/lib/auth";
import { orderBookedMinor, summarizeBooked, summarizeProductBooked } from "@/lib/analytics/money";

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
        await dbConnect();

        // Get query parameters for customization
        const url = new URL(request.url);
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30') || 30));
        const sinceStr = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

        const orders = await Order.find({ orgId: authCtx.orgId, date: { $gte: sinceStr } }).limit(100_000).lean();

        const summary = summarizeBooked(orders as never);
        const { unverifiedLines } = summarizeProductBooked(orders as never);
        const coverage = { ...summary.coverage, unverifiedLines };

        if (!orders.length) {
            return NextResponse.json({
                currency: 'INR',
                basis: 'booked_gross_snapshot',
                coverage,
                productSales: { labels: [], datasets: [] },
                revenuePerDay: { dates: [], revenues: [] }
            });
        }

        // Calculate date range
        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(endDate.getDate() - days);

        // Generate product sales data (snapshot values only; no catalog join)
        const productSales = generateProductSalesData(orders);
        
        // Generate revenue per day data (verified booked snapshots only)
        const revenuePerDay = generateRevenuePerDay(orders, startDate, endDate);

        const result: ProductAnalytics = {
            currency: 'INR',
            basis: 'booked_gross_snapshot',
            coverage,
            productSales,
            revenuePerDay
        };

        return NextResponse.json(result);

    } catch (error) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error("Error in product analytics:", error);
        return NextResponse.json({
            error: "Failed to generate product analytics",
            details: error instanceof Error ? error.message : "Unknown error"
        }, { status: 500 });
    }
}

function generateProductSalesData(orders: OrderLean[]) {
    // Units and booked revenue both come from order snapshots. Lines without
    // a value snapshot contribute units only; their revenue stays uncounted
    // and is reported via coverage.unverifiedLines.
    const { byProduct } = summarizeProductBooked(orders as never);
    const productSales = new Map<string, { units: number; bookedMinor: number }>(byProduct);

    // Sort products by sales volume and take top 10 and bottom 5
    const sortedProducts = Array.from(productSales.entries())
        .sort(([, a], [, b]) => b.units - a.units);

    const topProducts = sortedProducts.slice(0, 10);
    const bottomProducts = sortedProducts.slice(-5).reverse();

    // Combine for chart display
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
                backgroundColor: 'rgba(59, 130, 246, 0.8)' // Blue
            },
            {
                label: 'Revenue (₹)',
                data: revenueData,
                backgroundColor: 'rgba(16, 185, 129, 0.8)' // Green
            }
        ]
    };
}

function generateRevenuePerDay(orders: OrderLean[], startDate: Date, endDate: Date) {
    const dateMap = new Map<string, number>();

    // Initialize all dates in range with 0
    const currentDate = new Date(startDate);
    while (currentDate <= endDate) {
        const dateStr = currentDate.toISOString().split('T')[0];
        dateMap.set(dateStr, 0);
        currentDate.setDate(currentDate.getDate() + 1);
    }

    // Calculate verified booked revenue by date (snapshot only; unverified
    // and canceled orders contribute nothing and are counted in coverage).
    orders.forEach(order => {
        const orderDate = new Date(order.date);
        if (orderDate >= startDate && orderDate <= endDate) {
            const dateStr = orderDate.toISOString().split('T')[0];
            const booked = order.status === 'canceled' ? null : orderBookedMinor(order as never);
            if (booked === null) return;
            dateMap.set(dateStr, (dateMap.get(dateStr) || 0) + booked / 100);
        }
    });

    // Convert to arrays sorted by date
    const sortedEntries = Array.from(dateMap.entries()).sort(([a], [b]) => a.localeCompare(b));
    
    return {
        dates: sortedEntries.map(([date]) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
        revenues: sortedEntries.map(([, revenue]) => Math.round(revenue))
    };
}