import { createHash } from 'crypto';

export class CursorError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = 'CursorError';
  }
}

export interface CursorPayload {
  v: 1;
  /** Hash binding the cursor to the filter/sort it was issued under. */
  f: string;
  /** Sort-key values of the last returned row (dates as ISO strings). */
  k: Array<string | number | null>;
  /** Tie-breaker _id of the last returned row. */
  id: string;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return '"__undefined__"';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value instanceof RegExp) return JSON.stringify({ $regex: value.source, $options: value.flags });
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

export function filterHash(filter: unknown): string {
  return createHash('sha256').update(stableStringify(filter)).digest('hex').slice(0, 16);
}

export function encodeCursor(payload: Omit<CursorPayload, 'v'>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...payload }), 'utf8').toString('base64url');
}

export function decodeCursor(
  value: string | null,
  expectedFilterHash: string,
): CursorPayload | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw new CursorError('Invalid cursor');
  }
  const p = parsed as Partial<CursorPayload>;
  if (!p || p.v !== 1 || typeof p.f !== 'string' || !Array.isArray(p.k) || typeof p.id !== 'string' || !p.id) {
    throw new CursorError('Invalid cursor');
  }
  if (p.f !== expectedFilterHash) {
    throw new CursorError('Cursor does not match the current filters');
  }
  return p as CursorPayload;
}

export type SortDirection = 1 | -1;
export interface SortField {
  field: string;
  dir: SortDirection;
  /** 'date' values are decoded back to Date for the keyset filter. */
  type?: 'date' | 'number' | 'string';
}

function decodeValue(raw: string | number | null, field: SortField): string | number | Date | null {
  if (raw === null) return null;
  if (field.type === 'date') {
    const d = new Date(String(raw));
    if (Number.isNaN(d.getTime())) throw new CursorError('Invalid cursor');
    return d;
  }
  if (field.type === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new CursorError('Invalid cursor');
    return n;
  }
  return String(raw);
}

/**
 * Build the lexicographic keyset continuation filter for a compound sort
 * (fields in order, `_id` always the final ascending/descending tie-break
 * matching the last field's direction is handled by the caller via idDir).
 */
export function keysetFilter(
  sort: SortField[],
  cursor: CursorPayload,
  idField = '_id',
  idDir: SortDirection = -1,
  transformId?: (id: string) => unknown,
): Record<string, unknown> {
  if (cursor.k.length !== sort.length) throw new CursorError('Invalid cursor');
  let idValue: unknown = cursor.id;
  if (transformId) {
    try {
      idValue = transformId(cursor.id);
    } catch {
      throw new CursorError('Invalid cursor');
    }
  }
  const values = sort.map((field, i) => decodeValue(cursor.k[i], field));
  const ors: Array<Record<string, unknown>> = [];
  for (let i = 0; i <= sort.length; i++) {
    const clause: Record<string, unknown> = {};
    for (let j = 0; j < i; j++) {
      clause[sort[j].field] = values[j];
    }
    if (i < sort.length) {
      const field = sort[i];
      clause[field.field] = field.dir === -1 ? { $lt: values[i] } : { $gt: values[i] };
    } else {
      clause[idField] = idDir === -1 ? { $lt: idValue } : { $gt: idValue };
    }
    ors.push(clause);
  }
  return { $or: ors };
}

export function cursorFromRow(
  row: Record<string, unknown>,
  sort: SortField[],
  hash: string,
): string {
  const k = sort.map((field) => {
    const value = row[field.field];
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'number' || typeof value === 'string') return value;
    return value == null ? null : String(value);
  });
  return encodeCursor({ f: hash, k, id: String(row._id) });
}

export function parseLimit(
  raw: string | null,
  options?: { default?: number; max?: number },
): number {
  const max = options?.max ?? 100;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return options?.default ?? 25;
  return Math.min(max, Math.floor(parsed));
}

/** Merge a keyset $or clause into a base filter without clobbering its $or. */
export function withKeyset(
  baseFilter: Record<string, unknown>,
  sort: SortField[],
  cursor: CursorPayload | null,
  idDir: SortDirection = -1,
  transformId?: (id: string) => unknown,
): Record<string, unknown> {
  if (!cursor) return baseFilter;
  const keyset = keysetFilter(sort, cursor, '_id', idDir, transformId);
  return { $and: [baseFilter, keyset] };
}
