import { overviewWindow } from '../lib/analytics/overview';
import { buildPlainReport, type ReportDb } from '../lib/reports/query';
import { limitSlices, presentChart, readChoice, spreadsheet } from '../lib/reports/plain';

test('a spreadsheet opens in Excel and does not run formulas', () => {
  const file = spreadsheet(['Date', 'Orders'], [['2026-11-20', '4'], ['=2+2', '0']]);
  expect(file.charCodeAt(0)).toBe(0xfeff);
  expect(file).toContain('2026-11-20,4');
  expect(file).toContain("'=2+2");
  expect(file).not.toContain('\n=2+2');
});

test('a pie keeps the largest names and groups the rest', () => {
  const limited = limitSlices(['a', 'b', 'c'], [1, 9, 3], 2);
  expect(limited.labels).toEqual(['b', 'c', 'Other']);
  expect(limited.values).toEqual([9, 3, 1]);
  const drawn = presentChart('pie', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], [{ label: 'Orders', values: [1, 2, 3, 4, 5, 6, 7, 8, 9] }], false);
  expect(drawn.labels).toHaveLength(9);
  expect(drawn.labels.at(-1)).toBe('Other');
  expect(drawn.warning).toContain('spreadsheet');
});

test('unknown choices fall back to orders each day', () => {
  expect(readChoice({ question: 'sql', picture: 'sankey', number: 'dax', days: '2' })).toEqual({
    question: 'orders_each_day', picture: 'line', number: 'orders', days: 30,
  });
});

test('each day is present, including days with no orders', async () => {
  const window = overviewWindow(7);
  const db: ReportDb = {
    collection() {
      return {
        aggregate: () => ({ toArray: async () => [{ _id: window.today, orders: 2, bookedMinor: 15000 }] }),
        find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
      };
    },
  };
  const report = await buildPlainReport(db, 'org_a', { question: 'orders_each_day', picture: 'line', number: 'orders', days: 7 });
  expect(report.rows).toHaveLength(7);
  expect(report.rows.at(-1)).toEqual([window.today, '2', '150']);
  expect(report.rows[0][1]).toBe('0');
  expect(report.empty).toBe(false);
  expect(report.sentence).toContain('2 orders');
  expect(report.note).toContain('not cash');
});

test('low stock is a side-by-side bar, not a pie of warehouse names', async () => {
  const db: ReportDb = {
    collection() {
      return {
        aggregate: () => ({ toArray: async () => [] }),
        find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [
          { name: 'Sugar', quantity: 2, stock_alert_level: 10 },
          { name: 'Rice', quantity: 0, stock_alert_level: 4 },
        ] }) }) }),
      };
    },
  };
  const report = await buildPlainReport(db, 'org_a', { question: 'running_low', picture: 'bars', number: 'both', days: 30 });
  expect(report.horizontal).toBe(true);
  expect(report.datasets.map((set) => set.label)).toEqual(['Pieces on hand', 'Restock line']);
  expect(report.columns).toEqual(['Item', 'Pieces on hand', 'Restock line']);
  expect(report.sentence).toContain('2 items');
});
