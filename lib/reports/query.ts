import { overviewWindow } from '@/lib/analytics/overview';
import {
  presentChart,
  questionById,
  type Picture,
  type PlainReport,
  type ReportChoice,
  type ReportDataset,
} from '@/lib/reports/plain';

interface AggregateCursor<T> {
  toArray(): Promise<T[]>;
}

interface FindCursor<T> {
  sort(spec: Record<string, number>): { limit(count: number): { toArray(): Promise<T[]> } };
}

export interface ReportCollection {
  aggregate(pipeline: Record<string, unknown>[], options?: { maxTimeMS?: number }): AggregateCursor<Record<string, unknown>>;
  find(filter: Record<string, unknown>, options?: { projection?: Record<string, number> }): FindCursor<Record<string, unknown>>;
}

export interface ReportDb {
  collection(name: string): ReportCollection;
}

const STATUS_LABEL: Record<string, string> = {
  pending: 'Waiting',
  'pending fulfillment': 'Waiting to pack',
  'partially fulfilled': 'Partly sent',
  fulfilled: 'Sent',
  canceled: 'Canceled',
};

function statusLabel(value: string): string {
  return STATUS_LABEL[value] ?? value;
}

function dayLabel(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-IN', {
    day: 'numeric', month: 'short', timeZone: 'UTC',
  });
}

function money(minor: number): string {
  return String(Math.round(minor) / 100);
}

function countText(value: number, one: string, many: string): string {
  return `${value} ${value === 1 ? one : many}`;
}

function finish(
  choice: ReportChoice,
  title: string,
  sentence: string,
  note: string,
  labels: string[],
  datasets: ReportDataset[],
  columns: string[],
  rows: string[][],
  empty: boolean,
): PlainReport {
  const spec = questionById(choice.question)!;
  const drawn = presentChart(choice.picture, labels, datasets, spec.timeSeries);
  return {
    title,
    sentence,
    note,
    warning: drawn.warning,
    picture: choice.picture,
    horizontal: choice.picture === 'bars' && (choice.question === 'top_products' || choice.question === 'running_low'),
    labels: drawn.labels,
    datasets: drawn.datasets,
    columns,
    rows,
    empty,
  };
}

export async function buildPlainReport(db: ReportDb, orgId: string, choice: ReportChoice): Promise<PlainReport> {
  if (choice.question === 'orders_each_day') return ordersEachDay(db, orgId, choice);
  if (choice.question === 'orders_by_status') return ordersByStatus(db, orgId, choice);
  if (choice.question === 'top_products') return topProducts(db, orgId, choice);
  return runningLow(db, orgId, choice);
}

async function ordersEachDay(db: ReportDb, orgId: string, choice: ReportChoice): Promise<PlainReport> {
  const window = overviewWindow(choice.days);
  const rows = await db.collection('orders').aggregate([
    { $match: { orgId, date: { $gte: window.currentStart, $lte: window.today } } },
    { $group: {
      _id: '$date',
      orders: { $sum: 1 },
      bookedMinor: { $sum: { $cond: [
        { $and: [{ $ne: ['$status', 'canceled'] }, { $eq: ['$pricing.currency', 'INR'] }, { $gte: ['$pricing.finalMinor', 0] }] },
        '$pricing.finalMinor',
        0,
      ] } },
    } },
  ], { maxTimeMS: 8000 }).toArray();
  const byDay = new Map(rows.map((row) => [String(row._id), row]));
  const dates = window.dates;
  const orders = dates.map((date) => Number(byDay.get(date)?.orders ?? 0));
  const booked = dates.map((date) => Number(byDay.get(date)?.bookedMinor ?? 0) / 100);
  const totalOrders = orders.reduce((sum, value) => sum + value, 0);
  const totalBooked = booked.reduce((sum, value) => sum + value, 0);
  const busiest = dates.reduce((best, date, index) => orders[index] > orders[best] ? index : best, 0);
  const showOrders = choice.number === 'orders' || choice.number === 'both';
  const showBooked = choice.number === 'booked' || choice.number === 'both';
  const datasets: ReportDataset[] = [];
  if (showOrders) datasets.push({ label: 'Number of orders', values: orders });
  if (showBooked) datasets.push({ label: 'Booked value (not cash)', values: booked.map((value) => Math.round(value * 100) / 100) });
  const sentence = totalOrders
    ? `In the last ${choice.days} days there were ${countText(totalOrders, 'order', 'orders')}. The busiest day was ${dayLabel(dates[busiest])} with ${countText(orders[busiest], 'order', 'orders')}.`
    : `No orders in the last ${choice.days} days.`;
  return finish(
    choice,
    'Orders each day',
    sentence,
    'Booked value is the value of orders placed. It is not cash received.',
    dates.map(dayLabel),
    datasets,
    ['Date', 'Orders', 'Booked value'],
    dates.map((date, index) => [date, String(orders[index]), money(Number(byDay.get(date)?.bookedMinor ?? 0))]),
    totalOrders === 0 && totalBooked === 0,
  );
}

async function ordersByStatus(db: ReportDb, orgId: string, choice: ReportChoice): Promise<PlainReport> {
  const window = overviewWindow(choice.days);
  const rows = await db.collection('orders').aggregate([
    { $match: { orgId, date: { $gte: window.currentStart, $lte: window.today } } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ], { maxTimeMS: 8000 }).toArray();
  const labels = rows.map((row) => statusLabel(String(row._id ?? 'Unknown')));
  const values = rows.map((row) => Number(row.count ?? 0));
  const total = values.reduce((sum, value) => sum + value, 0);
  const lead = labels[0] ? `${labels[0]} has the most, ${countText(values[0], 'order', 'orders')}.` : '';
  return finish(
    choice,
    'Where orders stand',
    total ? `In the last ${choice.days} days there were ${countText(total, 'order', 'orders')}. ${lead}` : `No orders in the last ${choice.days} days.`,
    'Each order is counted once, in the state it is in now.',
    labels,
    [{ label: 'Number of orders', values }],
    ['Status', 'Orders'],
    rows.map((row) => [statusLabel(String(row._id ?? 'Unknown')), String(row.count ?? 0)]),
    total === 0,
  );
}

async function topProducts(db: ReportDb, orgId: string, choice: ReportChoice): Promise<PlainReport> {
  const window = overviewWindow(choice.days);
  const rows = await db.collection('orders').aggregate([
    { $match: { orgId, date: { $gte: window.currentStart, $lte: window.today }, status: { $ne: 'canceled' } } },
    { $unwind: '$products' },
    { $group: { _id: '$products.name', units: { $sum: '$products.quantity' } } },
    { $sort: { units: -1, _id: 1 } },
    { $limit: 40 },
  ], { maxTimeMS: 8000 }).toArray();
  const labels = rows.map((row) => String(row._id || 'Unnamed product'));
  const values = rows.map((row) => Number(row.units ?? 0));
  const total = values.reduce((sum, value) => sum + value, 0);
  return finish(
    choice,
    'Products that sold most',
    total
      ? `${labels[0]} sold the most: ${countText(values[0], 'piece', 'pieces')} in the last ${choice.days} days.`
      : `No pieces sold in the last ${choice.days} days.`,
    rows.length === 40 ? 'The list stops at 40 products.' : 'Canceled orders are left out.',
    labels,
    [{ label: 'Pieces sold', values }],
    ['Product', 'Pieces sold'],
    rows.map((row) => [String(row._id || 'Unnamed product'), String(row.units ?? 0)]),
    total === 0,
  );
}

async function runningLow(db: ReportDb, orgId: string, choice: ReportChoice): Promise<PlainReport> {
  const rows = await db.collection('inventory').find(
    { orgId, $expr: { $lte: ['$quantity', '$stock_alert_level'] } },
    { projection: { name: 1, quantity: 1, stock_alert_level: 1 } },
  ).sort({ quantity: 1, name: 1 }).limit(40).toArray();
  const labels = rows.map((row) => String(row.name || 'Unnamed item'));
  const onHand = rows.map((row) => Number(row.quantity ?? 0));
  const alert = rows.map((row) => Number(row.stock_alert_level ?? 0));
  const datasets: ReportDataset[] = [];
  if (choice.number === 'on_hand' || choice.number === 'both') datasets.push({ label: 'Pieces on hand', values: onHand });
  if (choice.number === 'alert' || choice.number === 'both') datasets.push({ label: 'Restock line', values: alert });
  return finish(
    choice,
    'What is running low',
    rows.length
      ? `${countText(rows.length, 'item is', 'items are')} at or below the restock line.`
      : 'Nothing is at the restock line.',
    'This is pieces in the warehouse, not pieces sold.',
    labels,
    datasets,
    ['Item', 'Pieces on hand', 'Restock line'],
    rows.map((row) => [String(row.name || 'Unnamed item'), String(row.quantity ?? 0), String(row.stock_alert_level ?? 0)]),
    rows.length === 0,
  );
}

export function usesPicture(picture: Picture): boolean {
  return picture !== 'list';
}
