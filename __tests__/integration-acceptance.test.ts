/** @jest-environment node */
jest.unmock('mongodb');

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn(async () => ({})) }));
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(async () => ({ orgId: 'org_a', userId: 'u1', role: 'admin' })),
  requireWorkspace: jest.fn(async () => ({ orgId: 'org_a', userId: 'u1', role: 'admin' })),
  requirePermission: jest.fn(async () => ({ orgId: 'org_a', userId: 'u1', role: 'admin' })),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
jest.mock('@/models/Feedback', () => {
  type Doc = Record<string, any>;
  class Feedback {
    static docs: Doc[] = [];
    [key: string]: unknown;
    constructor(data: Doc) { Object.assign(this, data); }
    async save(): Promise<Doc> {
      const doc = { ...(this as Doc), _id: `fb-${Feedback.docs.length + 1}` };
      Feedback.docs.push(doc);
      return doc;
    }
    static find(filter: Doc = {}) {
      const filtered = Feedback.docs.filter((doc) => !filter.orgId || doc.orgId === filter.orgId);
      let limit = filtered.length;
      const query: Doc = {
        sort: () => query,
        limit: (n: number) => { limit = n; return query; },
        then: (resolve: (value: Doc[]) => void, reject: (reason: unknown) => void) =>
          Promise.resolve(filtered.slice(0, limit).map((doc) => ({ ...doc, toObject: () => doc }))).then(resolve, reject),
      };
      return query;
    }
  }
  return { Feedback };
});
jest.mock('@/models/Error', () => {
  type Doc = Record<string, any>;
  const matches = (doc: Doc, filter: Doc): boolean => {
    const base = Array.isArray(filter.$and) ? filter.$and[0] : filter;
    if (!base || typeof base !== 'object') return true;
    return (!base.orgId || doc.orgId === base.orgId) &&
      (!base.type || doc.type === base.type) &&
      (!base.severity || doc.severity === base.severity);
  };
  class ErrorModel {
    static docs: Doc[] = [];
    [key: string]: unknown;
    constructor(data: Doc) { Object.assign(this, data); }
    async save(): Promise<Doc> {
      const doc = { ...(this as Doc), _id: `err-${ErrorModel.docs.length + 1}` };
      ErrorModel.docs.push(doc);
      return doc;
    }
    static find(filter: Doc = {}) {
      const filtered = ErrorModel.docs.filter((doc) => matches(doc, filter));
      let limit = filtered.length;
      const query: Doc = {
        sort: () => query,
        limit: (n: number) => { limit = n; return query; },
        then: (resolve: (value: Doc[]) => void, reject: (reason: unknown) => void) =>
          Promise.resolve(filtered.slice(0, limit).map((doc) => ({ ...doc, toObject: () => doc }))).then(resolve, reject),
      };
      return query;
    }
    static countDocuments(filter: Doc = {}): Promise<number> {
      return Promise.resolve(ErrorModel.docs.filter((doc) => matches(doc, filter)).length);
    }
  }
  return { Error: ErrorModel };
});

import { NextRequest } from 'next/server';
import { GET as getFeedback, POST as postFeedback } from '../app/api/feedback/route';
import { GET as getErrors, POST as postError } from '../app/api/errors/route';
import { Feedback } from '@/models/Feedback';
import { Error as ErrorModel } from '@/models/Error';

const post = (path: string, body: unknown) => new NextRequest(`https://app.example${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  (Feedback as unknown as { docs: unknown[] }).docs.length = 0;
  (ErrorModel as unknown as { docs: unknown[] }).docs.length = 0;
});
afterEach(() => jest.restoreAllMocks());

describe('route-handler acceptance tests (replacing the former skipped placeholders)', () => {
  test('creates and retrieves feedback end-to-end scoped to the caller workspace', async () => {
    const created = await postFeedback(post('/api/feedback', {
      email: 'Customer@Example.test',
      review: 'Excellent synthetic service',
      type: 'good',
    }));
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    expect(createdBody.success).toBe(true);
    expect(createdBody.data).toMatchObject({ orgId: 'org_a', email: 'customer@example.test', type: 'good' });

    const listed = await getFeedback(new NextRequest('https://app.example/api/feedback'));
    expect(listed.status).toBe(200);
    const listedBody = await listed.json();
    expect(listedBody).toMatchObject({ success: true, count: 1 });
    expect(listedBody.data[0]._id).toBe(createdBody.data._id);
  });

  test('creates and retrieves errors end-to-end with cursor pagination metadata', async () => {
    const created = await postError(post('/api/errors', {
      errorMessage: 'Synthetic payment gateway timeout',
      type: 'System',
      severity: 'high',
    }));
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    expect(createdBody.data).toMatchObject({ orgId: 'org_a', severity: 'high' });

    const listed = await getErrors(new NextRequest('https://app.example/api/errors?severity=high'));
    expect(listed.status).toBe(200);
    const listedBody = await listed.json();
    expect(listedBody.success).toBe(true);
    expect(listedBody.pagination).toMatchObject({ totalCount: 1, nextCursor: null, hasNextPage: false });
    expect(listedBody.data[0]._id).toBe(createdBody.data._id);
  });

  test('handles a large batch of concurrent feedback writes and bounds reads', async () => {
    const responses = await Promise.all(Array.from({ length: 120 }, (_, index) =>
      postFeedback(post('/api/feedback', {
        email: `bulk${index}@example.test`,
        review: `Synthetic bulk review ${index}`,
        type: 'neutral',
      }))));
    expect(responses.every((response) => response.status === 201)).toBe(true);
    expect((Feedback as unknown as { docs: unknown[] }).docs).toHaveLength(120);

    const listed = await getFeedback(new NextRequest('https://app.example/api/feedback?limit=50'));
    const body = await listed.json();
    expect(body.data).toHaveLength(50);
    expect(typeof body.nextCursor).toBe('string');
  });

  test('handles concurrent error logging without losing entries', async () => {
    const responses = await Promise.all(Array.from({ length: 100 }, (_, index) =>
      postError(post('/api/errors', {
        errorMessage: `Synthetic concurrent failure ${index}`,
        type: index % 2 ? 'Customer' : 'System',
        severity: 'medium',
      }))));
    expect(responses.every((response) => response.status === 201)).toBe(true);
    expect((ErrorModel as unknown as { docs: unknown[] }).docs).toHaveLength(100);

    const listed = await getErrors(new NextRequest('https://app.example/api/errors?limit=100'));
    const body = await listed.json();
    expect(body.pagination.totalCount).toBe(100);
    expect(body.data).toHaveLength(100);
  });
});
