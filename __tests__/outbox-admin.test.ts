/** @jest-environment node */
jest.unmock('mongodb');
import { ObjectId } from 'mongodb';
import { NextRequest } from 'next/server';
import { GET, POST } from '../app/api/admin/outbox/route';
import dbConnect from '@/lib/mongodb';
import { requireCapability, AuthorizationError } from '@/lib/auth';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));

const EVENT_ID = new ObjectId('507f1f77bcf86cd799439011');

function setupDb({ event = null as any } = {}) {
  const updates: any[] = [];
  const audits: any[] = [];
  const chain = (rows: any[]) => ({
    sort: () => chain(rows),
    limit: () => chain(rows),
    toArray: async () => rows,
  });
  const db = {
    collection: (name: string) => {
      if (name === 'outbox_admin_audit') {
        return { insertOne: async (doc: any) => { audits.push(doc); return { insertedId: 'a1' }; } };
      }
      if (name !== 'outbox_events') throw new Error(`Unexpected collection ${name}`);
      return {
        aggregate: () => ({ toArray: async () => [
          { _id: 'pending', count: 3 },
          { _id: 'failed', count: 1 },
          { _id: 'completed', count: 9 },
        ] }),
        findOne: async (filter: any) => {
          if (filter.status?.$in) return { createdAt: new Date(Date.now() - 30 * 60_000) };
          return filter.orgId === 'org_a' && String(filter._id) === String(EVENT_ID) ? event : null;
        },
        find: () => chain([{
          _id: EVENT_ID, type: 'order.created', aggregateId: 'order-1', attempts: 10,
          lastError: 'projection unavailable',
          outcomes: { rollup: { status: 'done' }, memory: { status: 'failed', error: 'embedder down' } },
          updatedAt: new Date(),
        }]),
        countDocuments: async () => 13,
        updateOne: async (filter: any, update: any) => {
          updates.push({ filter, update });
          return { modifiedCount: 1 };
        },
      };
    },
  };
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db } });
  return { updates, audits };
}

beforeEach(() => {
  jest.clearAllMocks();
  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'admin-1', role: 'admin' });
});

test('overview is org-scoped and reports depth, age and failures', async () => {
  setupDb();
  const response = await GET(new NextRequest('https://app.example/api/admin/outbox'));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.counts).toEqual({ pending: 3, failed: 1, completed: 9 });
  expect(body.total).toBe(13);
  expect(body.oldestPendingAgeMs).toBeGreaterThan(29 * 60_000);
  expect(body.failed[0]).toMatchObject({ attempts: 10, lastError: 'projection unavailable' });
  expect(body.failed[0].outcomes.memory.status).toBe('failed');
});

test('overview denies unauthorized callers before database work', async () => {
  (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Forbidden', 403));
  const response = await GET(new NextRequest('https://app.example/api/admin/outbox'));
  expect(response.status).toBe(403);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('retry requeues an exhausted event and writes an audit record', async () => {
  const { updates, audits } = setupDb({
    event: { _id: EVENT_ID, orgId: 'org_a', status: 'failed', attempts: 10 },
  });
  const response = await POST(new NextRequest('https://app.example/api/admin/outbox', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry', eventId: String(EVENT_ID) }),
  }));
  expect(response.status).toBe(200);
  expect(updates[0].filter).toEqual({ orgId: 'org_a', _id: EVENT_ID });
  expect(updates[0].update.$set).toMatchObject({ status: 'pending', attempts: 0 });
  expect(audits[0]).toMatchObject({ orgId: 'org_a', actorUserId: 'admin-1', action: 'retry', previousStatus: 'failed' });
});

test('retry rejects completed events and malformed payloads', async () => {
  setupDb({ event: { _id: EVENT_ID, orgId: 'org_a', status: 'completed' } });
  const completed = await POST(new NextRequest('https://app.example/api/admin/outbox', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry', eventId: String(EVENT_ID) }),
  }));
  expect(completed.status).toBe(409);

  const malformed = await POST(new NextRequest('https://app.example/api/admin/outbox', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry', eventId: 'not-an-id' }),
  }));
  expect(malformed.status).toBe(400);
});
