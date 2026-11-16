import type { ScoreboardLane } from '../../types/tenant';

export interface ExportRow {
  sku?: string | null;
  title: string;
  lane: ScoreboardLane;
  quantityOnHand: number;
  inrAtRisk: number | null;
  reasonLine: string;
}

/** Ops fields only — no customer name, email, phone or address (spec §14 L6). */
export function buildCsvExport(rows: ExportRow[]): string {
  const header = 'sku,title,lane,quantity_on_hand,cost_value_exposed_inr,reason';
  const lines = rows.map((row) =>
    [
      csvCell(row.sku ?? ''),
      csvCell(row.title),
      csvCell(row.lane),
      String(row.quantityOnHand),
      row.inrAtRisk === null ? '' : String(row.inrAtRisk),
      csvCell(row.reasonLine),
    ].join(',')
  );
  return Buffer.from([header, ...lines].join('\n'), 'utf8').toString('base64');
}

export function buildWhatsappExport(rows: ExportRow[]): string {
  if (rows.length === 0) return 'Flow Point: no rows to action.';
  const lines = rows.map(
    (row, index) =>
      `${index + 1}. ${row.sku ?? row.title} — ${row.lane} — qty ${row.quantityOnHand}` +
      (row.inrAtRisk === null ? '' : ` — ₹${row.inrAtRisk} cost exposed`) +
      `\n   ${row.reasonLine}`
  );
  return `Flow Point priority list:\n${lines.join('\n')}`;
}

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}
