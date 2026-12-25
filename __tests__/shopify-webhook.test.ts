/** @jest-environment node */
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { POST } from '@/app/api/webhooks/shopify/route';

jest.mock('@/lib/mongodb', () => ({ __esModule: true, default: jest.fn() }));

const secret = 'shopify-app-secret';
const receiptInsert = jest.fn();
const receiptDelete = jest.fn();
const connectionUpdate = jest.fn();
const findOne = jest.fn();
const jobInsert = jest.fn();
const deleteMany = jest.fn();

const originalSecret = process.env.SHOPIFY_API_SECRET;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SHOPIFY_API_SECRET = secret;
  receiptInsert.mockResolvedValue({ acknowledged: true });
  receiptDelete.mockResolvedValue({ acknowledged: true });
  connectionUpdate.mockResolvedValue({ acknowledged: true });
  deleteMany.mockResolvedValue({ acknowledged: true, deletedCount: 2 });
  findOne.mockResolvedValue({ orgId: 'org_a', status: 'active' });
  jobInsert.mockResolvedValue({ acknowledged: true });
  (dbConnect as jest.Mock).mockResolvedValue({
    connection: {
      db: {
        collection: (name: string) => {
          if (name === 'webhook_receipts') {
            return { insertOne: receiptInsert, deleteOne: receiptDelete };
          }
          if (name === 'shop_connections') return { findOne, updateOne: connectionUpdate, deleteMany };
          if (name === 'shopify_jobs') return { insertOne: jobInsert, deleteMany };
          return { deleteMany };
          throw new Error(`Unexpected collection ${name}`);
        },
      },
    },
  });
});

afterAll(() => {
  if (originalSecret === undefined) delete process.env.SHOPIFY_API_SECRET;
  else process.env.SHOPIFY_API_SECRET = originalSecret;
});

function signed(body: string, headers: Record<string, string> = {}) {
  const hmac = createHmac('sha256', secret).update(Buffer.from(body)).digest('base64');
  return new NextRequest('https://app.example/api/webhooks/shopify', {
    method: 'POST',
    body,
    headers: {
      'x-shopify-hmac-sha256': hmac,
      'x-shopify-shop-domain': 'acme.myshopify.com',
      'x-shopify-webhook-id': 'wh_1',
      'x-shopify-topic': 'products/update',
      ...headers,
    },
  });
}

test('missing configuration fails closed', async () => {
  delete process.env.SHOPIFY_API_SECRET;
  expect((await POST(signed('{}'))).status).toBe(503);
  expect(dbConnect).not.toHaveBeenCalled();
});

test('invalid hmac is rejected before any write', async () => {
  const request = signed('{"note":"customer-secret"}', { 'x-shopify-hmac-sha256': 'not-a-signature' });
  expect((await POST(request)).status).toBe(401);
  expect(dbConnect).not.toHaveBeenCalled();
  expect(receiptInsert).not.toHaveBeenCalled();
});

test('a verified webhook is recorded once and queued without the raw body', async () => {
  const body = '{"note":"customer-secret-note"}';
  const response = await POST(signed(body));
  expect(response.status).toBe(200);
  expect(receiptInsert.mock.calls[0][0]).toMatchObject({
    shopDomain: 'acme.myshopify.com', webhookId: 'wh_1', topic: 'products/update',
  });
  expect(JSON.stringify(receiptInsert.mock.calls[0][0])).not.toContain('customer-secret-note');
  expect(jobInsert.mock.calls[0][0]).toMatchObject({
    orgId: 'org_a',
    shopDomain: 'acme.myshopify.com',
    type: 'shopify/webhook.received',
    topic: 'products/update',
    webhookId: 'wh_1',
    status: 'queued',
  });
  expect(JSON.stringify(jobInsert.mock.calls[0][0])).not.toContain('customer-secret-note');
  expect(connectionUpdate).not.toHaveBeenCalled();
});

test('a duplicate webhook id is a no-op and is not queued again', async () => {
  receiptInsert.mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000 }));
  expect((await POST(signed('{}'))).status).toBe(200);
  expect(jobInsert).not.toHaveBeenCalled();
});

test('uninstall revokes the stored token and does not queue a sync', async () => {
  const response = await POST(signed('{"shop_id":1}', { 'x-shopify-topic': 'app/uninstalled' }));
  expect(response.status).toBe(200);
  expect(connectionUpdate.mock.calls[0][1].$set).toMatchObject({
    status: 'uninstalled',
    accessTokenEnc: 'revoked',
    lastSyncStatus: 'unhealthy',
  });
  expect(jobInsert).not.toHaveBeenCalled();
});

test('customer privacy topics are receipted without queueing a job', async () => {
  const response = await POST(signed('{"customer":{"id":7}}', { 'x-shopify-topic': 'customers/redact' }));
  expect(response.status).toBe(200);
  expect(jobInsert).not.toHaveBeenCalled();
  expect(deleteMany).not.toHaveBeenCalled();
});

test('shop/redact deletes the workspace Flow Point data', async () => {
  const response = await POST(signed('{"shop_id":1}', { 'x-shopify-topic': 'shop/redact' }));
  expect(response.status).toBe(200);
  const collections = deleteMany.mock.calls.map((call) => call[0]);
  expect(deleteMany).toHaveBeenCalledTimes(8);
  expect(collections.every((filter: any) => filter.orgId === 'org_a' || filter.shopDomain === 'acme.myshopify.com')).toBe(true);
  expect(jobInsert).not.toHaveBeenCalled();
});

test('a failed queue write releases the receipt so Shopify can retry', async () => {
  jobInsert.mockRejectedValue(new Error('queue unavailable'));
  expect((await POST(signed('{}'))).status).toBe(500);
  expect(receiptDelete).toHaveBeenCalledWith({ shopDomain: 'acme.myshopify.com', webhookId: 'wh_1' });
});
