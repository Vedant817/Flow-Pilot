/** @jest-environment node */
jest.unmock('mongodb');
jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
jest.mock('@/lib/observability/health', () => ({
  getLiveness: jest.fn(() => ({ status: 'ok', generatedAt: '2026-11-25T00:00:00.000Z', uptimeMs: 42 })),
  getReadiness: jest.fn(),
  getQueueAges: jest.fn(async () => ({ outboxMs: 10, carrierJobsMs: 20, shopifyJobsMs: 30 })),
}));

import { NextRequest } from 'next/server';
import { GET as live } from '../app/api/health/live/route';
import { GET as ready } from '../app/api/health/ready/route';
import { GET as observability } from '../app/api/admin/observability/route';
import { requireCapability, AuthorizationError } from '@/lib/auth';
import { getReadiness } from '@/lib/observability/health';
import { resetTelemetryForTests } from '@/lib/observability/telemetry';

describe('health and observability routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetTelemetryForTests();
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'u1', role: 'admin' });
  });
  afterEach(() => jest.restoreAllMocks());

  test('liveness uses the public health capability', async () => {
    const response = await live(new NextRequest('https://app.example/api/health/live'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', uptimeMs: 42 });
    expect(requireCapability).toHaveBeenCalledWith('public.health', expect.anything());
    expect(response.headers.get('x-correlation-id')).toBeTruthy();
  });

  test('readiness propagates the 503 not-ready state', async () => {
    (getReadiness as jest.Mock).mockResolvedValue({
      status: 'not_ready',
      httpStatus: 503,
      checks: { database: { status: 'down', latencyMs: 0, errorClass: 'Error' } },
    });
    const response = await ready(new NextRequest('https://app.example/api/health/ready'));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ status: 'not_ready' });
  });

  test('admin observability requires the operate capability', async () => {
    (requireCapability as jest.Mock).mockRejectedValue(new AuthorizationError('Forbidden', 403));
    const denied = await observability(new NextRequest('https://app.example/api/admin/observability'));
    expect(denied.status).toBe(403);

    (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'u1', role: 'admin' });
    const allowed = await observability(new NextRequest('https://app.example/api/admin/observability'));
    expect(allowed.status).toBe(200);
    const body = await allowed.json();
    expect(body.queueAges).toMatchObject({ outboxMs: 10, carrierJobsMs: 20, shopifyJobsMs: 30 });
    expect(body.slos.slos.find((slo: { id: string }) => slo.id === 'jobs.outbox_queue_age'))
      .toMatchObject({ owner: 'platform', state: 'ok' });
    expect(Array.isArray(body.metrics.operations)).toBe(true);
  });
});
