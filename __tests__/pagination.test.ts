/** @jest-environment node */
jest.unmock('mongodb');
import { NextRequest } from 'next/server';
import {
  CursorError,
  cursorFromRow,
  decodeCursor,
  encodeCursor,
  filterHash,
  keysetFilter,
  parseLimit,
  withKeyset,
} from '../lib/pagination/cursor';
import { GET } from '../app/api/inventory/route';
import { Inventory } from '@/models/Inventory';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/models/Inventory', () => ({ Inventory: { find: jest.fn(), countDocuments: jest.fn(), aggregate: jest.fn() } }));
jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn(async () => ({})) }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

describe('cursor codec', () => {
  test('round-trips and binds to the filter hash', () => {
    const hash = filterHash({ orgId: 'org_a' });
    const encoded = encodeCursor({ f: hash, k: ['Rice'], id: 'id-1' });
    expect(decodeCursor(encoded, hash)).toMatchObject({ k: ['Rice'], id: 'id-1' });
    expect(() => decodeCursor(encoded, filterHash({ orgId: 'org_b' }))).toThrow(CursorError);
    expect(() => decodeCursor('not-a-cursor', hash)).toThrow(CursorError);
    expect(decodeCursor(null, hash)).toBeNull();
  });

  test('keyset filters walk descending and ascending compound sorts', () => {
    const desc = keysetFilter(
      [{ field: 'issuedAt', dir: -1, type: 'date' }, { field: 'priority', dir: -1, type: 'number' }],
      { v: 1, f: 'h', k: ['2026-11-25T00:00:00.000Z', 5], id: 'id-9' },
      '_id', -1,
    );
    const ors = (desc.$or as Array<Record<string, any>>);
    expect(ors).toHaveLength(3);
    expect(ors[0].issuedAt).toEqual({ $lt: new Date('2026-11-25T00:00:00.000Z') });
    expect(ors[1].issuedAt).toEqual(new Date('2026-11-25T00:00:00.000Z'));
    expect(ors[1].priority).toEqual({ $lt: 5 });
    expect(ors[2]).toEqual({ issuedAt: new Date('2026-11-25T00:00:00.000Z'), priority: 5, _id: { $lt: 'id-9' } });

    const asc = withKeyset({ orgId: 'org_a' }, [{ field: 'name', dir: 1, type: 'string' }],
      { v: 1, f: 'h', k: ['Rice'], id: 'id-2' }, 1);
    expect((asc.$and as any[])[1].$or[0]).toEqual({ name: { $gt: 'Rice' } });
  });

  test('cursorFromRow serializes dates and ids', () => {
    const sort = [{ field: 'issuedAt', dir: -1 as const, type: 'date' as const }];
    const cursor = cursorFromRow({ _id: 'x1', issuedAt: new Date('2026-11-25T00:00:00.000Z') }, sort, 'hash');
    expect(decodeCursor(cursor, 'hash')).toMatchObject({ k: ['2026-11-25T00:00:00.000Z'], id: 'x1' });
  });

  test('filter hash binds regex search terms, not just filter shape', () => {
    const rice = filterHash({ filter: { orgId: 'org_a', $or: [{ name: /rice/i }] } });
    const sugar = filterHash({ filter: { orgId: 'org_a', $or: [{ name: /sugar/i }] } });
    const riceSensitive = filterHash({ filter: { orgId: 'org_a', $or: [{ name: /rice/ }] } });
    expect(rice).not.toBe(sugar);
    expect(rice).not.toBe(riceSensitive);
    expect(rice).toBe(filterHash({ filter: { $or: [{ name: /rice/i }], orgId: 'org_a' } }));
  });

  test('keyset tie-breaker can be converted for native ObjectId collections', () => {
    const transformed = keysetFilter(
      [{ field: 'createdAt', dir: -1, type: 'date' }],
      { v: 1, f: 'h', k: ['2026-11-25T00:00:00.000Z'], id: '507f1f77bcf86cd799439011' },
      '_id', -1,
      (id) => ({ oid: id }),
    );
    const ors = transformed.$or as Array<Record<string, any>>;
    expect(ors[1]._id).toEqual({ $lt: { oid: '507f1f77bcf86cd799439011' } });
    expect(() => keysetFilter(
      [{ field: 'createdAt', dir: -1, type: 'date' }],
      { v: 1, f: 'h', k: ['2026-11-25T00:00:00.000Z'], id: 'not-an-object-id' },
      '_id', -1,
      () => { throw new Error('bad id'); },
    )).toThrow(CursorError);
  });

  test('parseLimit bounds defaults and maxima', () => {
    expect(parseLimit(null)).toBe(25);
    expect(parseLimit('999')).toBe(100);
    expect(parseLimit('0')).toBe(25);
    expect(parseLimit('10', { default: 500, max: 500 })).toBe(10);
  });
});

describe('inventory list cursor flow', () => {
  const rows = [
    { _id: 'id-1', name: 'Rice', orgId: 'org_a' },
    { _id: 'id-2', name: 'Sugar', orgId: 'org_a' },
    { _id: 'id-3', name: 'Wheat', orgId: 'org_a' },
  ];

  function mockFind() {
    const sort = jest.fn(() => chain);
    const limit = jest.fn(() => chain);
    const lean = jest.fn(async () => rows);
    const chain: any = { sort, limit, lean, skip: jest.fn(() => { throw new Error('skip must not be used'); }) };
    (Inventory.find as jest.Mock).mockReturnValue(chain);
    (Inventory.countDocuments as jest.Mock).mockResolvedValue(3);
    (Inventory.aggregate as jest.Mock).mockResolvedValue([{ totalProducts: 3, totalValue: 0, lowStock: 0, categories: 1 }]);
    return chain;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'u1', role: 'admin' });
  });

  test('first page returns nextCursor without offset reads', async () => {
    mockFind();
    const response = await GET(new NextRequest('https://app.example/api/inventory?limit=2'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toHaveLength(2);
    expect(body.pagination.nextCursor).toBeTruthy();
    expect(body.pagination.page).toBeUndefined();
  });

  test('search uses indexed prefix ranges instead of substring regex', async () => {
    mockFind();
    await GET(new NextRequest('https://app.example/api/inventory?limit=2&q=Rice'));
    const filter = (Inventory.find as jest.Mock).mock.calls[0][0] as Record<string, any>;
    const fields = (filter.$or as Array<Record<string, unknown>>).map((clause) => Object.keys(clause)[0]);
    expect(fields).toEqual(['nameKey', 'categoryKey', 'warehouseKey']);
    expect(JSON.stringify(filter)).not.toContain('$regex');
  });

  test('cursor from another filter is rejected with 400', async () => {
    mockFind();
    const first = await (await GET(new NextRequest('https://app.example/api/inventory?limit=2&category=Grocery'))).json();
    const response = await GET(new NextRequest(
      `https://app.example/api/inventory?limit=2&category=${'Other'}&cursor=${first.pagination.nextCursor}`,
    ));
    expect(response.status).toBe(400);
  });

  test('denied callers are refused before reads', async () => {
    (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Forbidden', 403));
    const response = await GET(new NextRequest('https://app.example/api/inventory'));
    expect(response.status).toBe(403);
    expect(Inventory.find).not.toHaveBeenCalled();
  });
});
