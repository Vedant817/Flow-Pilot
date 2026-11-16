export type CostKeyField = 'sku' | 'shopify_variant_id';

export interface ParsedCostRow {
  key: string;
  unitCostInr: number;
}

export interface CostCsvResult {
  rows: ParsedCostRow[];
  keyField: CostKeyField;
  error?: string;
}

const MAX_ROWS = 10_000;
const MAX_UNIT_COST = 10_000_000;

/**
 * Minimal RFC-4180 reader for the two locked header shapes:
 * `sku,unit_cost_inr` or `shopify_variant_id,unit_cost_inr`.
 * No customer data is accepted by this format.
 */
export function parseCostCsv(input: string): CostCsvResult {
  const text = input.replace(/^\uFEFF/, '');
  const records = parseRecords(text);
  if (records.length === 0) return { rows: [], keyField: 'sku', error: 'CSV is empty' };

  const header = records[0].map((cell) => cell.trim().toLowerCase().replace(/^"|"$/g, ''));
  const costIndex = header.indexOf('unit_cost_inr');
  const skuIndex = header.indexOf('sku');
  const variantIndex = header.indexOf('shopify_variant_id');
  if (costIndex < 0 || (skuIndex < 0 && variantIndex < 0)) {
    return {
      rows: [],
      keyField: 'sku',
      error: 'Header must include unit_cost_inr and either sku or shopify_variant_id',
    };
  }
  const keyField: CostKeyField = skuIndex >= 0 ? 'sku' : 'shopify_variant_id';
  const keyIndex = skuIndex >= 0 ? skuIndex : variantIndex;

  const rows: ParsedCostRow[] = [];
  for (const record of records.slice(1)) {
    if (record.every((cell) => cell.trim() === '')) continue;
    if (rows.length >= MAX_ROWS) {
      return { rows: [], keyField, error: `CSV exceeds ${MAX_ROWS} rows` };
    }
    const key = (record[keyIndex] ?? '').trim();
    const rawCost = (record[costIndex] ?? '').trim();
    const cost = Number(rawCost);
    if (!key || !rawCost || !Number.isFinite(cost) || cost < 0 || cost > MAX_UNIT_COST) {
      return { rows: [], keyField, error: 'Invalid key or unit_cost_inr value' };
    }
    rows.push({ key, unitCostInr: Math.round(cost * 100) / 100 });
  }
  if (rows.length === 0) return { rows, keyField, error: 'No cost rows found' };
  return { rows, keyField };
}

function parseRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      record.push(field);
      field = '';
    } else if (char === '\n') {
      record.push(field.replace(/\r$/, ''));
      records.push(record);
      record = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field.length > 0 || record.length > 0) {
    record.push(field.replace(/\r$/, ''));
    records.push(record);
  }
  return records;
}
