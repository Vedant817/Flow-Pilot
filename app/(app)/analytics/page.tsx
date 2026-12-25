'use client'
import { useState, useCallback, memo, useEffect } from 'react'
import { 
    BarChart3, 
    TrendingUp, 
    Users, 
    Package, 
    DollarSign, 
    ShoppingCart,
    ArrowUpRight,
    ArrowDownRight,
    Calendar,
    RefreshCw,
    Eye,
    Star,
    Clock,
    CheckCircle2
} from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { spreadsheet } from '@/lib/reports/plain'

interface AnalyticsData {
    summary: {
        totalOrders: number;
        totalRevenue: number;
        averageOrderValue: number | null;
        totalProducts: number;
        totalCustomers: number;
        revenueGrowth: number | null;
        orderGrowth: number | null;
        topSellingProduct: string;
    };
    recentActivity: {
        recentOrders: number;
        pendingOrders: number;
        fulfilledOrders: number;
        lowStockItems: number;
    };
    performanceMetrics: {
        conversionRate: number | null;
        fulfillmentRate: number | null;
        averageProcessingTime: string | null;
        customerSatisfaction: number | null;
    };
    monetaryCoverage?: { complete: boolean; pricedOrders: number; unpricedOrders: number; basis: string; invalidCreditRecords: number };
    freshness?: { generatedAt: string; timeZone: string };
    chartData: {
        orderTrends: {
            dates: string[];
            orders: number[];
            revenue: number[];
        };
        productPerformance: {
            categories: string[];
            sales: number[];
        };
        customerInsights: {
            newCustomers: number;
            returningCustomers: number;
            topSpenders: Array<{ name: string; amount: number }>;
        };
    };
}

const StatCard = memo(({ 
    title, 
    value, 
    subtitle, 
    icon, 
    growth, 
    color = 'bg-blue-50 text-blue-600',
    loading = false 
}: {
    title: string;
    value: string | number;
    subtitle?: string;
    icon: React.ReactNode;
    growth?: number | null;
    color?: string;
    loading?: boolean;
}) => (
    <Card className="bg-white border border-slate-200 hover:shadow-lg transition-all duration-200">
        <CardContent className="p-6">
            <div className="flex items-center justify-between">
                <div className="flex-1">
                    <p className="text-sm font-medium text-slate-600 mb-1">{title}</p>
                    {loading ? (
                        <div className="animate-pulse">
                            <div className="h-8 bg-slate-200 rounded w-24 mb-2"></div>
                            <div className="h-4 bg-slate-200 rounded w-16"></div>
                        </div>
                    ) : (
                        <>
                            <p className="text-3xl font-bold text-slate-900">{typeof value === 'number' ? value.toLocaleString() : value}</p>
                            {(subtitle || growth !== undefined) && (
                                <div className="flex items-center gap-2 mt-1">
                                    {typeof growth === 'number' && (
                                        <span className={`inline-flex items-center gap-1 text-xs font-medium ${
                                            growth >= 0 ? 'text-green-600' : 'text-red-600'
                                        }`}>
                                            {growth >= 0 ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />}
                                            {Math.abs(growth)}%
                                        </span>
                                    )}
                                    {subtitle && (
                                        <span className="text-xs text-slate-500">{subtitle}</span>
                                    )}
                                </div>
                            )}
                        </>
                    )}
                </div>
                <div className={`w-12 h-12 rounded-xl flex items-center justify-center ${color}`}>
                    {icon}
                </div>
            </div>
        </CardContent>
    </Card>
));
StatCard.displayName = 'StatCard';

function downloadSheet(filename: string, columns: string[], rows: string[][]) {
    const blob = new Blob([spreadsheet(columns, rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
}

const SimpleChart = memo(({ 
    data, 
    labels,
    title, 
    loading = false
}: {
    data: number[];
    labels: string[];
    title: string;
    loading?: boolean;
}) => {
    const maxValue = Math.max(...data, 1);
    const points = data.map((value, index) => ({ value, label: labels[index] ?? String(index + 1) }));
    const hasValue = points.some((point) => point.value > 0);
    
    if (loading) {
        return (
            <div className="animate-pulse">
                <div className="h-6 bg-slate-200 rounded w-32 mb-4"></div>
                <div className="space-y-2">
                    {Array(5).fill(0).map((_, i) => (
                        <div key={i} className="h-8 bg-slate-200 rounded"></div>
                    ))}
                </div>
            </div>
        );
    }

    if (!hasValue) {
        return <p className="text-sm text-slate-600">Nothing to draw for this period.</p>;
    }

    return (
        <div>
            <h3 className="text-lg font-semibold text-slate-900 mb-4">{title}</h3>
            <div className="overflow-x-auto">
                <div className="flex items-end gap-1 h-44" style={{ minWidth: points.length > 16 ? points.length * 36 : undefined }}>
                    {points.map((point) => (
                        <div key={`${point.label}-${point.value}`} className="flex min-w-0 flex-1 flex-col items-center justify-end h-full">
                            <div
                                className="w-full bg-gradient-to-t from-blue-600 to-blue-300 rounded-t"
                                style={{ height: point.value <= 0 ? '0px' : `${Math.max((point.value / maxValue) * 100, 6)}%` }}
                                title={`${point.label}: ${point.value}`}
                            />
                            <span className="mt-1 w-full truncate text-center text-[10px] text-slate-600" title={point.label}>{point.label}</span>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
});
SimpleChart.displayName = 'SimpleChart';

const TabButton = memo(({ label, isActive, onClick, icon }: { 
    label: string; 
    isActive: boolean; 
    onClick: () => void;
    icon: React.ReactNode;
}) => (
    <button 
        onClick={onClick}
        className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-lg font-medium transition-all duration-200 ${
            isActive 
                ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow-lg' 
                : 'text-slate-700 bg-white border border-slate-200 hover:border-slate-300 hover:bg-slate-50'
        }`}
    >
        {icon}
        {label}
    </button>
));
TabButton.displayName = 'TabButton';

export default function AnalyticsPage() {
    const [activeTab, setActiveTab] = useState('overview');
    const [data, setData] = useState<AnalyticsData | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [timeRange, setTimeRange] = useState(30);

    const fetchData = useCallback(async () => {
        try {
            setLoading(true);
            setError(null);
            
            const response = await fetch(`/api/analytics-overview?days=${timeRange}`);
            if (!response.ok) {
                throw new Error(`HTTP error! Status: ${response.status}`);
            }
            
            const analyticsData = await response.json();
            setData(analyticsData);
        } catch (error) {
            console.error('Error fetching analytics:', error);
            setError(error instanceof Error ? error.message : 'Failed to load analytics');
        } finally {
            setLoading(false);
        }
    }, [timeRange]);

    useEffect(() => {
        fetchData();
    }, [fetchData]);

    const handleTabChange = useCallback((tab: string) => {
        setActiveTab(tab);
    }, []);

    const handleTimeRangeChange = useCallback((range: number) => {
        setTimeRange(range);
    }, []);

    const handleRefresh = useCallback(() => {
        fetchData();
    }, [fetchData]);

    if (error) {
        return (
            <div className="min-h-screen bg-gradient-to-br from-slate-50 via-blue-50 to-indigo-50 p-6">
                <Card className="max-w-md mx-auto mt-20">
                    <CardContent className="p-6 text-center">
                        <div className="text-red-500 mb-4">
                            <svg className="w-16 h-16 mx-auto" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L3.732 16.5c-.77.833.192 2.5 1.732 2.5z" />
                            </svg>
                        </div>
                        <h3 className="text-lg font-semibold text-slate-900 mb-2">Failed to Load Analytics</h3>
                        <p className="text-slate-600 mb-4">{error}</p>
                        <button 
                            onClick={handleRefresh}
                            className="bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700 transition-colors"
                        >
                            Try Again
                        </button>
                    </CardContent>
                </Card>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-gradient-to-br from-slate-50 via-blue-50 to-indigo-50">
            <div className="p-6">
                {data?.monetaryCoverage && <div role={data.monetaryCoverage.complete ? 'note' : 'alert'}
                    className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-slate-800">
                    <p>{data.monetaryCoverage.basis}.</p>
                    <p>Verified priced orders: {data.monetaryCoverage.pricedOrders}; unpriced orders excluded: {data.monetaryCoverage.unpricedOrders};
                        invalid credits excluded: {data.monetaryCoverage.invalidCreditRecords}.</p>
                    {!data.monetaryCoverage.complete && <p>These monetary totals are incomplete verified subtotals, not full company revenue.</p>}
                    {data.freshness && <p>Generated {new Date(data.freshness.generatedAt).toLocaleString()} · {data.freshness.timeZone}</p>}
                </div>}
                {/* Header */}
                <div className="mb-8">
                    <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                        <div>
                            <h1 className="text-3xl font-bold text-slate-900 mb-2">Analytics Dashboard</h1>
                            <p className="text-slate-600">Comprehensive insights into your business performance</p>
                        </div>
                        
                        <div className="flex flex-col sm:flex-row gap-3">
                            <div className="flex items-center gap-2">
                                <Calendar className="w-4 h-4 text-slate-500" />
                                <select 
                                    value={timeRange}
                                    onChange={(e) => handleTimeRangeChange(Number(e.target.value))}
                                    className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                                >
                                    <option value={7}>Last 7 days</option>
                                    <option value={30}>Last 30 days</option>
                                    <option value={90}>Last 90 days</option>
                                </select>
                            </div>
                            <button
                                onClick={handleRefresh}
                                className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors text-sm font-medium"
                            >
                                <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                                Refresh
                            </button>
                        </div>
                    </div>
                </div>

                {/* Navigation Tabs */}
                <div className="mb-6">
                    <div className="flex flex-wrap gap-3">
                        <TabButton 
                            label="Overview"
                            icon={<Eye className="w-4 h-4" />}
                            isActive={activeTab === 'overview'}
                            onClick={() => handleTabChange('overview')}
                        />
                        <TabButton 
                            label="Performance"
                            icon={<BarChart3 className="w-4 h-4" />}
                            isActive={activeTab === 'performance'}
                            onClick={() => handleTabChange('performance')}
                        />
                        <TabButton 
                            label="Customers"
                            icon={<Users className="w-4 h-4" />}
                            isActive={activeTab === 'customers'}
                            onClick={() => handleTabChange('customers')}
                        />
                    </div>
                </div>

                {/* Overview Tab */}
                {activeTab === 'overview' && (
                    <div className="space-y-6">
                        {/* Key Metrics */}
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                            <StatCard
                                title="Net Booked Value"
                                value={data?.summary.totalRevenue ? `₹${data.summary.totalRevenue.toLocaleString()}` : '₹0'}
                                growth={data?.summary.revenueGrowth}
                                subtitle="vs last period"
                                icon={<DollarSign className="w-6 h-6" />}
                                color="bg-green-50 text-green-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Total Orders"
                                value={data?.summary.totalOrders || 0}
                                growth={data?.summary.orderGrowth}
                                subtitle="vs last period"
                                icon={<ShoppingCart className="w-6 h-6" />}
                                color="bg-blue-50 text-blue-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Total Customers"
                                value={data?.summary.totalCustomers || 0}
                                subtitle="unique customers"
                                icon={<Users className="w-6 h-6" />}
                                color="bg-purple-50 text-purple-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Avg Order Value"
                                value={data?.summary.averageOrderValue != null ? `₹${data.summary.averageOrderValue.toFixed(2)}` : 'Unavailable'}
                                subtitle="per order"
                                icon={<TrendingUp className="w-6 h-6" />}
                                color="bg-orange-50 text-orange-600"
                                loading={loading}
                            />
                        </div>

                        {/* Activity Overview */}
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                            <StatCard
                                title="Recent Orders"
                                value={data?.recentActivity.recentOrders || 0}
                                subtitle="in selected period"
                                icon={<Calendar className="w-6 h-6" />}
                                color="bg-cyan-50 text-cyan-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Pending Orders"
                                value={data?.recentActivity.pendingOrders || 0}
                                subtitle="need attention"
                                icon={<Clock className="w-6 h-6" />}
                                color="bg-yellow-50 text-yellow-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Fulfilled Orders"
                                value={data?.recentActivity.fulfilledOrders || 0}
                                subtitle="completed"
                                icon={<CheckCircle2 className="w-6 h-6" />}
                                color="bg-green-50 text-green-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Low Stock Items"
                                value={data?.recentActivity.lowStockItems || 0}
                                subtitle="need restock"
                                icon={<Package className="w-6 h-6" />}
                                color="bg-red-50 text-red-600"
                                loading={loading}
                            />
                        </div>

                        {/* Charts */}
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                            <Card className="bg-white border border-slate-200">
                                <CardHeader>
                                    <CardTitle className="flex items-center gap-2">
                                        <BarChart3 className="w-5 h-5 text-blue-600" />
                                        Order Trends
                                    </CardTitle>
                                </CardHeader>
                                <CardContent>
                                    <SimpleChart 
                                        data={data?.chartData.orderTrends.orders || []}
                                        labels={data?.chartData.orderTrends.dates || []}
                                        title="Daily Orders"
                                        loading={loading}
                                    />
                                    <button type="button" className="mt-3 text-sm font-medium text-blue-700" onClick={() => downloadSheet(
                                        'daily-orders.csv',
                                        ['Day', 'Orders'],
                                        (data?.chartData.orderTrends.dates ?? []).map((day, index) => [day, String(data?.chartData.orderTrends.orders[index] ?? 0)]),
                                    )}>Download Excel</button>
                                </CardContent>
                            </Card>

                            <Card className="bg-white border border-slate-200">
                                <CardHeader>
                                    <CardTitle className="flex items-center gap-2">
                                        <Package className="w-5 h-5 text-green-600" />
                                        On-hand Stock by Category
                                    </CardTitle>
                                </CardHeader>
                                <CardContent>
                                    <SimpleChart 
                                        data={data?.chartData.productPerformance.sales || []}
                                        labels={data?.chartData.productPerformance.categories || []}
                                        title="On-hand Stock by Category (units)"
                                        loading={loading}
                                    />
                                    <button type="button" className="mt-3 text-sm font-medium text-blue-700" onClick={() => downloadSheet(
                                        'stock-by-category.csv',
                                        ['Category', 'Pieces on hand'],
                                        (data?.chartData.productPerformance.categories ?? []).map((category, index) => [category, String(data?.chartData.productPerformance.sales[index] ?? 0)]),
                                    )}>Download Excel</button>
                                </CardContent>
                            </Card>
                        </div>
                    </div>
                )}

                {/* Performance Tab */}
                {activeTab === 'performance' && (
                    <div className="space-y-6">
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                            <StatCard
                                title="Conversion Rate"
                                value={data?.performanceMetrics.conversionRate == null ? 'Unavailable' : `${data.performanceMetrics.conversionRate}%`}
                                subtitle="visitor to customer"
                                icon={<TrendingUp className="w-6 h-6" />}
                                color="bg-blue-50 text-blue-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Fulfillment Rate"
                                value={data?.performanceMetrics.fulfillmentRate == null ? 'Unavailable' : `${data.performanceMetrics.fulfillmentRate.toFixed(1)}%`}
                                subtitle="orders completed"
                                icon={<CheckCircle2 className="w-6 h-6" />}
                                color="bg-green-50 text-green-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Avg Processing"
                                value={data?.performanceMetrics.averageProcessingTime || 'N/A'}
                                subtitle="order to fulfillment"
                                icon={<Clock className="w-6 h-6" />}
                                color="bg-purple-50 text-purple-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Customer Rating"
                                value={data?.performanceMetrics.customerSatisfaction ?? 'Unavailable'}
                                subtitle="satisfaction score"
                                icon={<Star className="w-6 h-6" />}
                                color="bg-yellow-50 text-yellow-600"
                                loading={loading}
                            />
                        </div>

                        <Card className="bg-white border border-slate-200">
                            <CardHeader>
                                <CardTitle className="flex items-center gap-2">
                                    <DollarSign className="w-5 h-5 text-green-600" />
                                    Booked Value Trends
                                </CardTitle>
                            </CardHeader>
                            <CardContent>
                                <SimpleChart 
                                    data={data?.chartData.orderTrends.revenue || []}
                                    labels={data?.chartData.orderTrends.dates || []}
                                    title="Daily Net Booked Value (₹)"
                                    loading={loading}
                                />
                                <button type="button" className="mt-3 text-sm font-medium text-blue-700" onClick={() => downloadSheet(
                                    'booked-value.csv',
                                    ['Day', 'Booked value'],
                                    (data?.chartData.orderTrends.dates ?? []).map((day, index) => [day, String(data?.chartData.orderTrends.revenue[index] ?? 0)]),
                                )}>Download Excel</button>
                            </CardContent>
                        </Card>
                    </div>
                )}

                {/* Customers Tab */}
                {activeTab === 'customers' && (
                    <div className="space-y-6">
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                            <StatCard
                                title="New Customers"
                                value={data?.chartData.customerInsights.newCustomers || 0}
                                subtitle="in selected period"
                                icon={<Users className="w-6 h-6" />}
                                color="bg-blue-50 text-blue-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Returning Customers"
                                value={data?.chartData.customerInsights.returningCustomers || 0}
                                subtitle="repeat buyers"
                                icon={<Users className="w-6 h-6" />}
                                color="bg-green-50 text-green-600"
                                loading={loading}
                            />
                            <StatCard
                                title="Top Selling Product"
                                value={data?.summary.topSellingProduct || 'N/A'}
                                subtitle="most popular item"
                                icon={<Package className="w-6 h-6" />}
                                color="bg-purple-50 text-purple-600"
                                loading={loading}
                            />
                        </div>

                        <Card className="bg-white border border-slate-200">
                            <CardHeader>
                                <CardTitle className="flex items-center gap-2">
                                    <Star className="w-5 h-5 text-yellow-600" />
                                    Top Booked Customers
                                </CardTitle>
                            </CardHeader>
                            <CardContent>
                                {loading ? (
                                    <div className="space-y-3">
                                        {Array(5).fill(0).map((_, i) => (
                                            <div key={i} className="animate-pulse flex justify-between items-center">
                                                <div className="h-4 bg-slate-200 rounded w-1/3"></div>
                                                <div className="h-4 bg-slate-200 rounded w-1/4"></div>
                                            </div>
                                        ))}
                                    </div>
                                ) : (
                                    <div className="space-y-3">
                                        {data?.chartData.customerInsights.topSpenders.map((customer, index) => (
                                            <div key={index} className="flex justify-between items-center p-3 bg-slate-50 rounded-lg">
                                                <div className="flex items-center gap-3">
                                                    <div className="w-8 h-8 bg-blue-100 rounded-full flex items-center justify-center text-blue-600 text-sm font-bold">
                                                        {index + 1}
                                                    </div>
                                                    <span className="font-medium text-slate-900">{customer.name}</span>
                                                </div>
                                                <span className="font-bold text-green-600">₹{customer.amount.toLocaleString()}</span>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </CardContent>
                        </Card>
                    </div>
                )}
            </div>
        </div>
    );
}