interface OrderLean {
    _id: unknown;
    date: string;
    name: string;
    email: string;
    status?: string;
    pricing?: { finalMinor?: number; discountMinor?: number; currency?: string };
    products?: Array<{ name: string; quantity: number; lineValueMinor?: number }>;
}

import { NextRequest, NextResponse } from "next/server";
import dbConnect from "@/lib/mongodb";
import { Order } from "@/models/Order";
import { AuthorizationError, requireWorkspace } from "@/lib/auth";
import { orderBookedMinor, summarizeBooked } from "@/lib/analytics/money";

interface CustomerAnalytics {
    currency: 'INR';
    basis: 'booked_gross_snapshot';
    coverage: { orders: number; verifiedOrders: number; unverifiedOrders: number; canceledOrders: number };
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

export async function GET(request: NextRequest) {
    try {
        const authCtx = await requireWorkspace();
        await dbConnect();

        const url = new URL(request.url);
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30') || 30));
        const sinceStr = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

        // Bound reads: trend window uses date-filtered query; aggregate stats still bounded at 100k docs
        const orders = await Order.find({
            orgId: authCtx.orgId,
            date: { $gte: sinceStr },
        }).limit(100_000).lean();

        const coverage = summarizeBooked(orders as never).coverage;

        if (!orders.length) {
            return NextResponse.json({
                currency: 'INR',
                basis: 'booked_gross_snapshot',
                coverage,
                orderTrends: { dates: [], counts: [] },
                frequentCustomers: { names: [], counts: [] },
                topSpenders: { names: [], amounts: [] }
            });
        }

        // Calculate date range for trends
        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(endDate.getDate() - days);

        // Generate order trends data
        const orderTrends = generateOrderTrends(orders, startDate, endDate);
        
        // Generate frequent customers data
        const frequentCustomers = generateFrequentCustomers(orders);
        
        // Generate top spenders data
        const topSpenders = generateTopSpenders(orders);

        const result: CustomerAnalytics = {
            currency: 'INR',
            basis: 'booked_gross_snapshot',
            coverage,
            orderTrends,
            frequentCustomers,
            topSpenders
        };

        return NextResponse.json(result);

    } catch (error) {
        if (error instanceof AuthorizationError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error("Error in customer analytics:", error);
        return NextResponse.json({
            error: "Failed to generate customer analytics",
            details: error instanceof Error ? error.message : "Unknown error"
        }, { status: 500 });
    }
}

function generateOrderTrends(orders: OrderLean[], startDate: Date, endDate: Date) {
    const dateMap = new Map<string, number>();
    
    // Initialize all dates in range with 0
    const currentDate = new Date(startDate);
    while (currentDate <= endDate) {
        const dateStr = currentDate.toISOString().split('T')[0];
        dateMap.set(dateStr, 0);
        currentDate.setDate(currentDate.getDate() + 1);
    }

    // Count orders by date
    orders.forEach(order => {
        const orderDate = new Date(order.date);
        if (orderDate >= startDate && orderDate <= endDate) {
            const dateStr = orderDate.toISOString().split('T')[0];
            dateMap.set(dateStr, (dateMap.get(dateStr) || 0) + 1);
        }
    });

    // Convert to arrays sorted by date
    const sortedEntries = Array.from(dateMap.entries()).sort(([a], [b]) => a.localeCompare(b));
    
    return {
        dates: sortedEntries.map(([date]) => new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })),
        counts: sortedEntries.map(([, count]) => count)
    };
}

function generateFrequentCustomers(orders: OrderLean[]) {
    const customerMap = new Map<string, number>();

    // Count orders per customer
    orders.forEach(order => {
        const customerName = order.name || 'Unknown';
        customerMap.set(customerName, (customerMap.get(customerName) || 0) + 1);
    });

    // Sort by frequency and take top 10
    const sortedCustomers = Array.from(customerMap.entries())
        .sort(([, a], [, b]) => b - a)
        .slice(0, 10);

    return {
        names: sortedCustomers.map(([name]) => name),
        counts: sortedCustomers.map(([, count]) => count)
    };
}

function generateTopSpenders(orders: OrderLean[]) {
    const customerSpending = new Map<string, number>();

    // Verified booked snapshots only — quantity is never a currency proxy,
    // and unverified/canceled orders contribute nothing (see coverage).
    orders.forEach(order => {
        if (order.status === 'canceled') return;
        const booked = orderBookedMinor(order as never);
        if (booked === null) return;
        const customerName = order.name || 'Unknown';
        customerSpending.set(customerName, (customerSpending.get(customerName) || 0) + booked / 100);
    });

    // Sort by spending and take top 10
    const sortedSpenders = Array.from(customerSpending.entries())
        .sort(([, a], [, b]) => b - a)
        .slice(0, 10);

    return {
        names: sortedSpenders.map(([name]) => name),
        amounts: sortedSpenders.map(([, amount]) => Math.round(amount))
    };
}