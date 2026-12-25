/** @jest-environment node */
jest.unmock('mongodb');

import {
  assertSyntheticDataset,
  createSyntheticDataset,
  SyntheticStore,
  syntheticTenantId,
} from '../lib/load/seed';
import {
  evaluateBudgets,
  runConcurrent,
  runHttpChecks,
  summarizeSamples,
} from '../lib/load/runner';
import { runLoadCertification } from '../lib/load/scenarios';

describe('synthetic seed data', () => {
  test('is deterministic for a seed and changes with the seed', () => {
    const a = createSyntheticDataset({ seed: 7, tenants: 2, catalogSize: 20, ordersPerTenant: 5 });
    const b = createSyntheticDataset({ seed: 7, tenants: 2, catalogSize: 20, ordersPerTenant: 5 });
    const c = createSyntheticDataset({ seed: 8, tenants: 2, catalogSize: 20, ordersPerTenant: 5 });
    expect(b).toEqual(a);
    expect(c.orders[0].id).not.toBe(a.orders[0].id);
    expect(a.orders.every((order) => order.customerEmail.endsWith('@example.test'))).toBe(true);
  });

  test('rejects production-like tenants and customers', () => {
    const dataset = createSyntheticDataset({ seed: 1, tenants: 1, catalogSize: 2, ordersPerTenant: 1 });
    expect(() => assertSyntheticDataset(dataset)).not.toThrow();
    dataset.tenantIds[0] = 'org_production';
    expect(() => assertSyntheticDataset(dataset)).toThrow(/synthetic/);
  });

  test('store commands enforce stock, return, and lease invariants', () => {
    const dataset = createSyntheticDataset({ seed: 3, tenants: 1, catalogSize: 3, ordersPerTenant: 2 });
    const store = new SyntheticStore(dataset);
    const tenant = syntheticTenantId(3, 0);
    const item = dataset.inventory[0];
    expect(store.reserve(tenant, item.sku, item.quantity + 1)).toBe(false);
    expect(store.reserve(tenant, item.sku, 5)).toBe(true);
    expect(store.release(tenant, item.sku, 5)).toBe(true);

    const order = store.getOrder(dataset.orders[0].id)!;
    order.lines[0].fulfilledQuantity = 1;
    order.lines[0].reservedQuantity = 1;
    expect(store.receiveReturn(order.id, order.lines[0].sku, 2)).toBe(false);
    expect(store.receiveReturn(order.id, order.lines[0].sku, 1)).toBe(true);
    expect(store.cancelUnfulfilled(order.id)).toBe(1);
    expect(store.cancelUnfulfilled(order.id)).toBe(0);

    const event = store.claimNextOutbox('worker-a')!;
    expect(store.claimNextOutbox('worker-b')?.id).not.toBe(event.id);
    expect(store.completeOutbox(event.id, 'worker-b')).toBe(false);
    expect(store.completeOutbox(event.id, 'worker-a')).toBe(true);
  });
});

describe('concurrent runner metrics', () => {
  test('classifies errors and timeouts and computes percentiles', async () => {
    const metricsOf = summarizeSamples({
      operation: 'test.op',
      samples: [
        { operation: 'test.op', durationMs: 10, outcome: 'ok' },
        { operation: 'test.op', durationMs: 20, outcome: 'ok' },
        { operation: 'test.op', durationMs: 30, outcome: 'error', errorClass: 'Error' },
        { operation: 'test.op', durationMs: 40, outcome: 'timeout', errorClass: 'Error' },
      ],
      startedAt: 0,
      endedAt: 1000,
      queryVolume: 12,
      rssStartBytes: 1000,
      rssEndBytes: 3000,
    });
    expect(metricsOf).toMatchObject({
      count: 4,
      errors: 1,
      timeouts: 1,
      errorRatePct: 25,
      timeoutRatePct: 25,
      p50Ms: 20,
      p95Ms: 40,
      queryVolume: 12,
    });

    const { results, metrics } = await runConcurrent<string>({
      operation: 'test.tasks',
      concurrency: 2,
      timeoutMs: 5,
      tasks: [
        async () => 'ok',
        async () => { throw new TypeError('boom'); },
        () => new Promise<string>(() => undefined),
      ],
    });
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'timeout']);
    expect(metrics).toMatchObject({ count: 3, errors: 1, timeouts: 1 });
  });

  test('budget evaluation fails closed on missing data and breaches', () => {
    const samples = Array.from({ length: 20 }, () => ({ operation: 'x', durationMs: 2000, outcome: 'ok' as const }));
    const metrics = summarizeSamples({
      operation: 'x',
      samples,
      startedAt: 0,
      endedAt: 1000,
      queryVolume: 0,
      rssStartBytes: 0,
      rssEndBytes: 0,
    });
    const checks = evaluateBudgets(metrics);
    expect(checks.find((c) => c.metric === 'p95Ms')).toMatchObject({ value: 2000, passed: false });
    expect(checks.find((c) => c.metric === 'errorRatePct')?.passed).toBe(true);
  });

  test('HTTP checks measure injected fetch latency and failures', async () => {
    let calls = 0;
    const fetchFn = async () => {
      calls += 1;
      return calls <= 8 ? { ok: true, status: 200 } : { ok: false, status: 503 };
    };
    const { metrics } = await runHttpChecks({
      url: 'https://staging.example.test/api/health/live',
      requests: 10,
      concurrency: 5,
      fetchFn: fetchFn as never,
    });
    expect(metrics).toMatchObject({ operation: 'http.health', count: 10, errors: 2 });
    expect(metrics.memory.rssStartBytes).toBeGreaterThan(0);
  });
});

describe('load certification scenarios', () => {
  test(
    'passes contention, return/cancel, issuance/outbox, isolation, and pagination invariants on synthetic data',
    async () => {
      const report = await runLoadCertification({
        seed: 42,
        tenants: 3,
        catalogSize: 1000,
        ordersPerTenant: 50,
        concurrency: 8,
      });
      expect(report.mode).toBe('synthetic-in-memory');
      expect(report.scenarios.map((scenario) => scenario.name)).toEqual([
        'last-unit-contention',
        'concurrent-return-cancel',
        'issuance-outbox-race',
        'multi-tenant-isolation',
        'large-catalog-pagination',
      ]);
      for (const scenario of report.scenarios) {
        expect(scenario.invariants).not.toContain(false);
        expect(scenario.metrics.queryVolume).toBeGreaterThan(0);
        expect(scenario.metrics.count).toBeGreaterThan(0);
      }
      expect(report.passed).toBe(true);
      expect(report.claimBoundary).toContain('does not certify');
    },
    30_000,
  );
});
