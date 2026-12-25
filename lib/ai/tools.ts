import { dbConnect } from '@/lib/mongodb';
import type { AppRole } from '@/lib/authorization';
import { buildOverview, overviewWindow } from '@/lib/analytics/overview';
import { matchesSignals, type PromotionSignal } from '@/lib/promotions/engine';
import type { IPromotionScheme } from '@/models/PromotionScheme';

export interface ToolResult {
  tool: string;
  summary: string;
  facts: Record<string, unknown>;
  status?: 'available' | 'denied' | 'unavailable';
  generatedAt?: string;
}

export interface ToolContext {
  orgId: string;
  userId?: string;
  role?: AppRole;
  signal?: AbortSignal;
}

const DAY_MS = 86_400_000;

export async function toolOrdersOverview(context: ToolContext, days = 30): Promise<ToolResult> {
  const conn = await dbConnect();
  const db = conn.connection.db!;
  const since = new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);

  const [totals, statusRows] = await Promise.all([
    db
      .collection('orders')
      .aggregate([{ $match: { orgId: context.orgId, date: { $gte: since } } }, { $count: 'orders' }])
      .toArray(),
    db
      .collection('orders')
      .aggregate([
        { $match: { orgId: context.orgId, date: { $gte: since } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ])
      .toArray(),
  ]);

  const byStatus: Record<string, number> = {};
  for (const r of statusRows) byStatus[String(r._id)] = r.count;

  return {
    tool: 'orders_overview',
    summary: `Last ${days} days: ${totals[0]?.orders ?? 0} orders. Status mix: ${statusRows
      .map((r) => `${r._id}=${r.count}`)
      .join(', ') || 'none'}.`,
    facts: { windowDays: days, totalOrders: totals[0]?.orders ?? 0, byStatus },
  };
}

export async function toolRevenueSeries(context: ToolContext, days = 30): Promise<ToolResult> {
  const conn = await dbConnect();
  const overview = await buildOverview(conn.connection.db!, context.orgId, days, false);

  return {
    tool: 'revenue_series',
    summary: `Verified net booked order value over ${days} days: INR ${overview.summary.totalRevenue}. Unpriced orders: ${overview.monetaryCoverage.unpricedOrders}. This is not recognized revenue or cash.`,
    facts: { bookedValue: overview.summary.totalRevenue, coverage: overview.monetaryCoverage, daily: overview.chartData.orderTrends },
  };
}

export async function toolTopProducts(context: ToolContext, days = 30, limit = 8): Promise<ToolResult> {
  const conn = await dbConnect();
  const window = overviewWindow(days);
  const rows = await conn.connection.db!.collection('orders').aggregate<{ _id: string; name: string; units: number }>([
    { $match: { orgId: context.orgId, date: { $gte: window.currentStart, $lte: window.today }, status: { $ne: 'canceled' } } },
    { $unwind: '$products' }, { $group: { _id: { $ifNull: ['$products.productId', '$products.name'] }, name: { $first: '$products.name' }, units: { $sum: '$products.quantity' } } },
    { $sort: { units: -1, _id: 1 } }, { $limit: limit },
  ], { maxTimeMS: 8000 }).toArray();
  const top = rows.map(row => [row.name, row.units] as const);

  return {
    tool: 'top_products',
    summary: top.length
      ? `Top products by units (${days}d): ${top.map(([n, u]) => `${n}=${u}`).join(', ')}.`
      : `No sales recorded in the last ${days} days.`,
    facts: { top: top.map(([name, units]) => ({ name, units })) },
  };
}

export async function toolLowStock(context: ToolContext, limit = 10): Promise<ToolResult> {
  const conn = await dbConnect();
  const rows = await conn.connection.db!
    .collection('inventory')
    .find(
      { orgId: context.orgId, $expr: { $lte: ['$quantity', '$stock_alert_level'] } },
      { projection: { name: 1, quantity: 1, price: 1, stock_alert_level: 1 }, limit }
    )
    .sort({ quantity: 1 })
    .toArray();

  return {
    tool: 'low_stock',
    summary: rows.length
      ? `Low stock: ${rows.map((r) => `${r.name} (${r.quantity}/${r.stock_alert_level})`).join(', ')}.`
      : 'No items at or below alert level.',
    facts: { items: rows },
  };
}

export async function toolCustomerProfile(context: ToolContext, term: string): Promise<ToolResult> {
  const conn = await dbConnect();
  const db = conn.connection.db!;
  const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

  const agg = await db
    .collection('orders')
    .aggregate([
      { $match: { orgId: context.orgId, $or: [{ name: rx }, { email: rx }] } },
      {
        $group: {
          _id: '$email',
          name: { $first: '$name' },
          orderCount: { $sum: 1 },
          firstOrder: { $min: '$date' },
          lastOrder: { $max: '$date' },
          units: { $sum: { $sum: '$products.quantity' } },
        },
      },
      { $limit: 5 },
    ])
    .toArray();

  if (agg.length === 0) {
    return { tool: 'customer_profile', summary: `No customers matching "${term}".`, facts: {} };
  }

  return {
    tool: 'customer_profile',
    summary: agg
      .map(
        (c) =>
          `${c.name} (${c._id}): ${c.orderCount} orders, last on ${c.lastOrder}, ${c.units} units.`
      )
      .join(' | '),
    facts: { matches: agg },
  };
}

export async function toolInventoryValue(context: ToolContext): Promise<ToolResult> {
  const conn = await dbConnect();
  const agg = await conn.connection.db!
    .collection('inventory')
    .aggregate([
      { $match: { orgId: context.orgId } },
      {
        $group: {
          _id: null,
          skus: { $sum: 1 },
          units: { $sum: '$quantity' },
          value: { $sum: { $multiply: ['$quantity', '$price'] } },
        },
      },
    ])
    .toArray();

  const v = agg[0] ?? { skus: 0, units: 0, value: 0 };
  return {
    tool: 'inventory_value',
    summary: `Inventory: ${v.skus} SKUs, ${v.units} units, ₹${Number(v.value).toLocaleString('en-IN')} at cost.`,
    facts: v,
  };
}

export async function toolDealerNetwork(_context: ToolContext): Promise<ToolResult> {
  void _context;
  const conn = await dbConnect();
  const db = conn.connection.db!;
  const sourceId = 'uci-online-retail-352';

  const [summary, territories, riskAccounts] = await Promise.all([
    db.collection('demo_uci_dealers').aggregate([
      { $match: { sourceId } },
      { $group: {
        _id: null,
        dealers: { $sum: 1 },
        revenue: { $sum: '$revenue' },
        outstanding: { $sum: '$outstanding' },
        overdue: { $sum: '$overdue' },
        returns: { $sum: '$returnValue' },
        highRisk: { $sum: { $cond: [{ $in: ['$riskLevel', ['high', 'critical']] }, 1, 0] } },
        serviceLevel: { $avg: '$serviceLevel' },
      } },
    ]).next(),
    db.collection('demo_uci_dealers').aggregate([
      { $match: { sourceId } },
      { $group: { _id: '$country', revenue: { $sum: '$revenue' }, overdue: { $sum: '$overdue' }, dealers: { $sum: 1 } } },
      { $sort: { revenue: -1 } },
      { $limit: 5 },
    ]).toArray(),
    db.collection('demo_uci_dealers').find(
      { sourceId, riskLevel: { $in: ['high', 'critical'] } },
      { projection: { dealerCode: 1, country: 1, overdue: 1, creditUtilization: 1, riskScore: 1 }, sort: { riskScore: -1 }, limit: 5 }
    ).toArray(),
  ]);

  if (!summary) {
    return {
      tool: 'dealer_network',
      summary: 'The UCI public dealer demo has not been imported. Those rows are not this workspace\'s dealers.',
      facts: { importCommand: 'npm run data:import:uci -- --reset' },
    };
  }

  return {
    tool: 'dealer_network',
    summary: `UCI demo dealer network, not this workspace's dealers: ${summary.dealers} accounts, £${Math.round(summary.revenue).toLocaleString('en-GB')} revenue, £${Math.round(summary.overdue).toLocaleString('en-GB')} overdue, ${summary.highRisk} high-risk accounts, ${Number(summary.serviceLevel).toFixed(1)}% average service level.`,
    facts: { summary, topTerritories: territories, highestRiskAccounts: riskAccounts, source: 'UCI Online Retail, CC BY 4.0' },
  };
}

export async function toolSchemeEligibility(context: ToolContext, email: string): Promise<ToolResult> {
  const conn = await dbConnect();
  const db = conn.connection.db!;
  const orgId = context.orgId;
  const normalized = email.toLowerCase().trim();
  // Try customer_signals first (O(1)), fallback to orders aggregation
  let signal: PromotionSignal | null = await db.collection('customer_signals').findOne({ orgId, emailNormalized: normalized }) as unknown as PromotionSignal | null;
  if (!signal) {
    // fallback simple
    const orders = await db.collection('orders').countDocuments({ $or: [{ emailNormalized: normalized }, { email: { $regex: `^${normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } }] });
    if (orders === 0) return { tool: 'scheme_eligibility', summary: `No customer found for ${email}.`, facts: {} };
    signal = { email: normalized, frequency: orders } as unknown as PromotionSignal;
  }

  const now = new Date();
  const activeSchemes = await db.collection('promotion_schemes').find({ orgId, status: 'active', 'limits.validFrom': { $lte: now }, 'limits.validUntil': { $gte: now } }).limit(20).toArray();
  const matched: Array<{ code: unknown; title: unknown; benefitType: unknown }> = [];
  for (const s of activeSchemes) {
    const eligibility = s.eligibility as IPromotionScheme['eligibility'] | undefined;
    if (eligibility) {
      try {
        if (!matchesSignals(signal as PromotionSignal, eligibility, { toleranceOverride: eligibility.cadence?.toleranceMultiplier })) continue;
      } catch { continue; }
    }
    matched.push({ code: s.code, title: s.title, benefitType: s.benefitType });
  }

  const summary = matched.length
    ? `${email} is eligible for ${matched.length} scheme(s): ${matched.map((m) => m.code).join(', ')}. Signal: recency ${signal.recencyDays ?? '?'}d, freq ${signal.frequency ?? '?'}, regular ${signal.isRegular ?? '?'}.`
    : `${email} has no active eligible schemes. Signal: ${signal.segment || ''} recency ${signal.recencyDays ?? '?'}d.`;

  // Budget ≤600 chars
  const facts = { email: normalized, matched: matched.slice(0, 5), signal: { recencyDays: signal.recencyDays, frequency: signal.frequency, isRegular: signal.isRegular, isActiveTenured: signal.isActiveTenured, segment: signal.segment } };
  return { tool: 'scheme_eligibility', summary: summary.slice(0, 600), facts };
}

export async function toolCouponLookup(context: ToolContext, code: string): Promise<ToolResult> {
  const conn = await dbConnect();
  const normalized = code.toUpperCase().trim();
  const coupon = await conn.connection.db!.collection('coupons').findOne({ orgId: context.orgId, code: normalized });
  if (!coupon) return { tool: 'coupon_lookup', summary: `No coupon found for ${code}.`, facts: {} };
  const masked = `${String(coupon.email)[0]}***@${String(coupon.email).split('@')[1]}`;
  return {
    tool: 'coupon_lookup',
    summary: `Coupon ${coupon.code} status ${coupon.status}, scheme ${coupon.schemeCodeDenorm}, expires ${new Date(coupon.expiresAt).toLocaleDateString()}, email ${masked}.`,
    facts: { code: coupon.code, status: coupon.status, scheme: coupon.schemeCodeDenorm, expiresAt: coupon.expiresAt },
  };
}

export async function toolSchemeAnalytics(context: ToolContext): Promise<ToolResult> {
  try {
    const { getSchemeAnalytics } = await import('@/lib/promotions/analytics');
    const data = await getSchemeAnalytics(context.orgId);
    const totalIssued = data.reduce((s, r) => s + r.issued, 0);
    const totalRedeemed = data.reduce((s, r) => s + r.redeemed, 0);
    const rate = totalIssued ? Math.round((totalRedeemed / totalIssued) * 100) : 0;
    const top = data.slice(0, 3).map((r) => `${r.code}=${r.redeemed}/${r.issued}`).join(', ');
    return {
      tool: 'scheme_analytics',
      summary: `Schemes: ${data.length}, issued ${totalIssued}, redeemed ${totalRedeemed} (${rate}%). Top: ${top || 'none'}.`,
      facts: { totalIssued, totalRedeemed, schemes: data.slice(0, 5) },
    };
  } catch {
    return { tool: 'scheme_analytics', status: 'unavailable', summary: 'Scheme analytics could not be verified because the data tool failed.', facts: {} };
  }
}

export async function toolReferenceCatalog(context: ToolContext): Promise<ToolResult> {
  const db = (await dbConnect()).connection.db!;
  const [products, prices, rates, mandi] = await Promise.all([
    db.collection('reference_products').find({ orgId: context.orgId }, { projection: { name: 1, brand: 1, barcode: 1 } }).sort({ syncedAt: -1 }).limit(5).toArray(),
    db.collection('reference_prices').find({ orgId: context.orgId }, { projection: { name: 1, price: 1, currency: 1, place: 1, observedOn: 1 } }).sort({ observedOn: -1 }).limit(3).toArray(),
    db.collection('reference_fx').find({ orgId: context.orgId }, { projection: { rate: 1, rateDate: 1, pair: 1 } }).sort({ rateDate: -1 }).limit(1).toArray(),
    db.collection('reference_mandi').find({ orgId: context.orgId }, { projection: { commodity: 1, market: 1, modalPrice: 1, arrivalDate: 1 } }).sort({ arrivalDate: -1 }).limit(3).toArray(),
  ]);
  if (!products.length && !prices.length && !rates.length && !mandi.length) {
    return {
      tool: 'reference_catalog',
      summary: 'No public reference rows are stored for this workspace. An admin can sync Open Food Facts, Open Prices, Frankfurter, and data.gov.in. Those rows are not inventory or dealer accounts.',
      facts: { products: 0 },
    };
  }
  const names = products.map((row) => String(row.name ?? '')).filter(Boolean);
  const rate = rates[0];
  const parts = [
    names.length ? `Public product names: ${names.join(', ')}.` : '',
    rate ? `Display USD/INR rate ${rate.rate} on ${rate.rateDate}. Not an invoice rate.` : '',
    mandi.length ? `Mandi rows: ${mandi.map((row) => `${row.commodity} at ${row.market}`).join(', ')}. Not on-hand stock.` : '',
    prices.length ? `Shelf prices: ${prices.map((row) => `${row.name || row.place || 'item'} INR ${row.price}`).join(', ')}.` : '',
    'Contains Open Food Facts and Open Prices data under the Open Database License. Not this workspace inventory.',
  ].filter(Boolean);
  return {
    tool: 'reference_catalog',
    summary: parts.join(' '),
    facts: {
      products: products.map((row) => ({ name: row.name, barcode: row.barcode })),
      prices: prices.map((row) => ({ name: row.name, price: row.price, currency: row.currency, observedOn: row.observedOn })),
      rate: rate ? { pair: rate.pair, rate: rate.rate, rateDate: rate.rateDate } : null,
      mandi: mandi.map((row) => ({ commodity: row.commodity, market: row.market, modalPrice: row.modalPrice, arrivalDate: row.arrivalDate })),
    },
  };
}
