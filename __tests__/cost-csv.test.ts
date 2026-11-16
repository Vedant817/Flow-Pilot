/** @jest-environment node */
import { NextRequest } from 'next/server';
import { parseCostCsv } from '../lib/costs/csv';
import { POST } from '../app/api/costs/csv/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

describe('cost CSV parser', () => {
  test('accepts sku and variant headers', () => {
    expect(parseCostCsv('sku,unit_cost_inr\nTEE-BLU-M,350\n')).toEqual({
      rows: [{ key: 'TEE-BLU-M', unitCostInr: 350 }],
      keyField: 'sku',
    });
    expect(parseCostCsv('shopify_variant_id,unit_cost_inr\r\nv1,120.5\r\n').keyField).toBe('shopify_variant_id');
  });

  test('handles quoted fields and BOM', () => {
    const parsed = parseCostCsv('\uFEFFsku,unit_cost_inr\n"KURTA, RED",425\n');
    expect(parsed.rows[0]).toEqual({ key: 'KURTA, RED', unitCostInr: 425 });
  });

  test('rejects missing headers and corrupt costs', () => {
    expect(parseCostCsv('name,price\nTee,999\n').error).toContain('unit_cost_inr');
    expect(parseCostCsv('sku,unit_cost_inr\nTEE,abc\n').error).toContain('Invalid');
    expect(parseCostCsv('sku,unit_cost_inr\nTEE,-5\n').error).toBeDefined();
  });
});

describe('POST /api/costs/csv', () => {
  let bulkOps: any[];
  let inserted: any[];
  let bucketCount: number;

  beforeEach(() => {
    jest.clearAllMocks();
    (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'user-a', role: 'operator' });
    bulkOps = [];
    inserted = [];
    bucketCount = 1;
    (dbConnect as jest.Mock).mockResolvedValue({ connection: { db: {
      collection: (name: string) => {
        if (name === 'rate_limit_buckets') {
          return { findOneAndUpdate: async () => ({ count: bucketCount }) };
        }
        if (name === 'flowpoint_inventory') {
          return { bulkWrite: async (ops: any[]) => { bulkOps = ops; return { matchedCount: 1 }; } };
        }
        return { insertOne: async (doc: any) => { inserted.push({ collection: name, doc }); return { insertedId: 'x' }; } };
      },
    } } });
  });

  const request = (csv: string, contentType = 'multipart/form-data') => {
    const form = new FormData();
    form.set('file', new File([csv], 'costs.csv', { type: 'text/csv' }));
    const headers: Record<string, string> = contentType === 'multipart/form-data'
      ? {}
      : { 'content-type': contentType };
    return new NextRequest('https://app.example/api/costs/csv', { method: 'POST', headers, body: form });
  };

  test('denies unauthenticated callers before database access', async () => {
    (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Unauthorized', 401));
    expect((await POST(request('sku,unit_cost_inr\nA,1\n'))).status).toBe(401);
    expect(dbConnect).not.toHaveBeenCalled();
  });

  test('rejects non-multipart requests', async () => {
    expect((await POST(request('sku,unit_cost_inr\nA,1\n', 'application/json'))).status).toBe(415);
  });

  test('imports costs scoped to the organization and records a zero-value event', async () => {
    const response = await POST(request('sku,unit_cost_inr\nTEE-BLU-M,350\n'));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ rowCount: 1, matchedCount: 1, keyField: 'sku', recomputeQueued: true });
    expect(bulkOps[0].updateOne.filter).toEqual({ orgId: 'org_a', sku: 'TEE-BLU-M' });
    expect(bulkOps[0].updateOne.update.$set.costSource).toBe('csv');
    const event = inserted.find((i) => i.collection === 'action_events')?.doc;
    expect(event).toMatchObject({ orgId: 'org_a', kind: 'cost_csv_uploaded', inrActedOn: 0, actorUserId: 'user-a' });
  });

  test('limits one upload per organization per hour', async () => {
    bucketCount = 2;
    const response = await POST(request('sku,unit_cost_inr\nTEE-BLU-M,350\n'));
    expect(response.status).toBe(429);
    expect(bulkOps).toHaveLength(0);
  });
});
