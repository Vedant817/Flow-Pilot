/** @jest-environment node */
jest.unmock('mongodb');
jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(async () => ({ orgId: 'org_a', userId: 'u1', role: 'admin' })),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

import { NextRequest } from 'next/server';
import { ObjectId } from 'mongodb';
import { GET } from '../app/api/network/dealers/route';
import dbConnect from '@/lib/mongodb';

const rows = [
  { _id: new ObjectId('507f1f77bcf86cd799439001'), dealerCode: 'D1', revenue: 300 },
  { _id: new ObjectId('507f1f77bcf86cd799439002'), dealerCode: 'D2', revenue: 200 },
  { _id: new ObjectId('507f1f77bcf86cd799439003'), dealerCode: 'D3', revenue: 100 },
];

const find = jest.fn((_filter: any, _options: any) => ({ toArray: async () => rows }));
const collection = {
  find,
  countDocuments: jest.fn(async () => 3),
  distinct: jest.fn(async () => ['India']),
};

describe('dealer network cursor pagination', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    collection.find.mockImplementation((_filter: any, _options: any) => ({ toArray: async () => rows }));
    (dbConnect as jest.Mock).mockResolvedValue({
      connection: { db: { collection: () => collection } },
    });
  });
  afterEach(() => jest.restoreAllMocks());

  test('bounds reads, sorts with _id tie-breaker, and returns nextCursor', async () => {
    const response = await GET(new NextRequest('https://app.example/api/network/dealers?limit=2&sort=revenue'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toHaveLength(2);
    expect(body.pagination).toMatchObject({ limit: 2, total: 3 });
    expect(typeof body.pagination.nextCursor).toBe('string');
    expect(body.pagination.page).toBeUndefined();

    const options = find.mock.calls[0][1];
    expect(options.limit).toBe(3);
    expect(options.skip).toBeUndefined();
    expect(options.sort).toEqual({ revenue: -1, _id: -1 });
  });

  test('search uses indexed prefix ranges instead of substring regex', async () => {
    const response = await GET(new NextRequest('https://app.example/api/network/dealers?limit=2&q=UCI-1'));
    expect(response.status).toBe(200);
    const filter = find.mock.calls[0][0] as Record<string, any>;
    const fields = (filter.$or as Array<Record<string, unknown>>).map((clause) => Object.keys(clause)[0]);
    expect(fields).toEqual(['nameKey', 'dealerCodeKey', 'customerIdKey']);
    expect(JSON.stringify(filter)).not.toContain('$regex');
  });

  test('rejects cursors replayed under different filters or sorts', async () => {
    const first = await (await GET(new NextRequest('https://app.example/api/network/dealers?limit=2&risk=high'))).json();
    const replayFilter = await GET(new NextRequest(
      `https://app.example/api/network/dealers?limit=2&risk=low&cursor=${first.pagination.nextCursor}`,
    ));
    expect(replayFilter.status).toBe(400);

    const replaySort = await GET(new NextRequest(
      `https://app.example/api/network/dealers?limit=2&risk=high&sort=riskScore&cursor=${first.pagination.nextCursor}`,
    ));
    expect(replaySort.status).toBe(400);
  });
});
