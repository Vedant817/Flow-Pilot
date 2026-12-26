/** @jest-environment node */
jest.unmock('mongodb');

import {
  exportSpan,
  flushTelemetry,
  getMetricsSnapshot,
  logEvent,
  observeHttpRequest,
  recordOperation,
  registerTelemetry,
  resetTelemetryForTests,
  runWithTelemetryContext,
  sanitizeAttributes,
  withSpan,
  type SpanRecord,
} from '../lib/observability/telemetry';
import { evaluateSlos } from '../lib/observability/slo';
import { getLiveness, getReadiness } from '../lib/observability/health';

describe('structured telemetry', () => {
  beforeEach(() => {
    resetTelemetryForTests();
    registerTelemetry({ consoleEnabled: false });
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  test('sanitizes to allowlisted fields and redacts sensitive values', () => {
    const cleaned = sanitizeAttributes({
      orgId: 'org_a',
      operation: 'contact jane@example.com Bearer abcDEF123456',
      provider: 'mongodb+srv://user:pass@cluster.example/db',
      authorization: 'Bearer super-secret-token',
      token: 'super-secret-token',
      message: 'password: hunter2value',
    });
    expect(cleaned.orgId).toBe('org_a');
    expect(cleaned.authorization).toBeUndefined();
    expect(cleaned.token).toBeUndefined();
    expect(cleaned.message).toBeUndefined();
    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain('jane@example.com');
    expect(serialized).not.toContain('abcDEF123456');
    expect(serialized).not.toContain('pass@cluster');
    expect(serialized).not.toContain('super-secret-token');
    expect(serialized).toContain('[redacted]');
  });

  test('logEvent emits one JSON line without error messages or secrets', () => {
    registerTelemetry({ consoleEnabled: true });
    const info = jest.spyOn(console, 'info');
    const record = logEvent('info', 'test.event', {
      orgId: 'org_a',
      operation: 'call +91 98765 43210 with api_key=sk-live-1234567890',
    } as never);
    expect(info).toHaveBeenCalledTimes(1);
    const line = String(info.mock.calls[0][0]);
    expect(JSON.parse(line)).toMatchObject({ event: 'test.event', orgId: 'org_a' });
    expect(line).not.toContain('98765');
    expect(line).not.toContain('sk-live-1234567890');
    expect(record.level).toBe('info');
  });

  test('nested spans share a trace and link parents', async () => {
    const spans: SpanRecord[] = [];
    registerTelemetry({ consoleEnabled: false, exporter: async (span) => { spans.push(span); } });
    await runWithTelemetryContext({ correlationId: 'corr-12345678', source: 'test' }, async () => {
      await withSpan('outer.operation', { orgId: 'org_a' }, async () => {
        await withSpan('inner.operation', { kind: 'test' }, async () => undefined);
      });
    });
    await flushTelemetry();
    expect(spans).toHaveLength(2);
    const outer = spans.find((span) => span.name === 'outer.operation')!;
    const inner = spans.find((span) => span.name === 'inner.operation')!;
    expect(inner.traceId).toBe(outer.traceId);
    expect(inner.parentSpanId).toBe(outer.spanId);
    expect(getMetricsSnapshot().operations.map((op) => op.operation)).toEqual(
      expect.arrayContaining(['outer.operation', 'inner.operation']),
    );
  });

  test('exporter failure never breaks the business operation', async () => {
    registerTelemetry({
      consoleEnabled: false,
      exporter: async () => { throw new Error('collector down with secret'); },
    });
    const result = await withSpan('business.operation', { kind: 'write' }, async () => 'done');
    expect(result).toBe('done');
    await expect(flushTelemetry()).resolves.toBeUndefined();
    expect(getMetricsSnapshot().operations).toContainEqual(
      expect.objectContaining({ operation: 'business.operation', count: 1, errors: 0 }),
    );
  });

  test('business errors are recorded by class only and rethrown unchanged', async () => {
    const spans: SpanRecord[] = [];
    registerTelemetry({ consoleEnabled: false, exporter: async (span) => { spans.push(span); } });
    const failure = new TypeError('contact jane@example.com with token abc');
    await expect(withSpan('failing.operation', { kind: 'test' }, async () => { throw failure; }))
      .rejects.toBe(failure);
    await flushTelemetry();
    expect(spans[0]).toMatchObject({ status: 'error', errorClass: 'TypeError' });
    expect(JSON.stringify(spans[0])).not.toContain('jane@example.com');
    expect(JSON.stringify(spans[0])).not.toContain('token abc');
  });

  test('OTLP payload is well-formed and carries only sanitized attributes', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return { ok: true, status: 202 } as never;
    };
    const span: SpanRecord = {
      name: 'http.test',
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      startTimeUnixNano: '1000',
      endTimeUnixNano: '2000',
      durationMs: 1,
      status: 'ok',
      attributes: sanitizeAttributes({ orgId: 'org_a', status: 201 }),
    };
    const exported = await exportSpan(span, {
      serviceName: 'flowpilot-test',
      endpoint: 'https://collector.example/v1/traces',
      headers: { authorization: 'Bearer test-secret' },
      timeoutMs: 1000,
      consoleEnabled: false,
    }, fetchFn as never);
    expect(exported).toBe(true);
    expect(calls[0].url).toBe('https://collector.example/v1/traces');
    const body = JSON.parse(String(calls[0].init.body));
    const exportedSpan = body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(body.resourceSpans[0].resource.attributes[0]).toEqual({
      key: 'service.name', value: { stringValue: 'flowpilot-test' },
    });
    expect(exportedSpan).toMatchObject({ name: 'http.test', traceId: 'a'.repeat(32), status: { code: 1 } });
    expect(calls[0].init.body).not.toContain('token abc');
  });

  test('HTTP observation preserves correlation and converts throws to a generic 500', async () => {
    const headers = new Headers({ 'x-correlation-id': 'corr-12345678' });
    const ok = await observeHttpRequest<Response>({
      headers,
      operation: 'http.test.ok',
      handler: async () => new Response(JSON.stringify({ ok: true }), { status: 201 }),
    });
    expect(ok.status).toBe(201);
    expect(ok.headers.get('x-correlation-id')).toBe('corr-12345678');
    expect(ok.headers.get('x-trace-id')).toMatch(/^[0-9a-f]{32}$/);

    const failed = await observeHttpRequest<Response>({
      headers: new Headers(),
      operation: 'http.test.fail',
      handler: async () => { throw new Error('secret@example.com exploded'); },
    });
    expect(failed.status).toBe(500);
    const body = await failed.text();
    expect(body).not.toContain('secret@example.com');
    expect(JSON.parse(body)).toMatchObject({ error: 'Internal error' });
    expect(getMetricsSnapshot().operations).toContainEqual(
      expect.objectContaining({ operation: 'http.test.fail', errors: 1 }),
    );
  });
});

describe('SLO evaluation', () => {
  beforeEach(() => resetTelemetryForTests());

  test('reports ok, breached, and unknown states with owners and runbooks', () => {
    recordOperation('http.orders.read', 100, 'ok');
    recordOperation('http.orders.read', 200, 'ok');
    recordOperation('ai.copilot.answer', 500, 'error');
    const evaluated = evaluateSlos({
      operations: getMetricsSnapshot().operations,
      queueAges: { outboxMs: 60_000, carrierJobsMs: null, shopifyJobsMs: 1_000_000 },
    });
    const byId = Object.fromEntries(evaluated.slos.map((slo) => [slo.id, slo]));
    expect(byId['http.availability']).toMatchObject({ state: 'ok', owner: 'platform' });
    expect(byId['http.latency_p95']).toMatchObject({ state: 'ok', value: 200 });
    expect(byId['jobs.outbox_queue_age']).toMatchObject({ state: 'ok', value: 60_000 });
    expect(byId['jobs.carrier_queue_age']).toMatchObject({ state: 'unknown', value: null });
    expect(byId['jobs.shopify_queue_age']).toMatchObject({
      state: 'breached',
      owner: 'integrations',
      runbook: '/docs/observability-runbook.md#shopify-queue-age',
    });
    expect(byId['ai.copilot_error_rate']).toMatchObject({ state: 'breached', value: 100 });
    expect(evaluated.status).toBe('degraded');
  });

  test('empty signals are unknown, not silently ok', () => {
    const evaluated = evaluateSlos({
      operations: [],
      queueAges: { outboxMs: null, carrierJobsMs: null, shopifyJobsMs: null },
    });
    expect(evaluated.status).toBe('unknown');
    expect(evaluated.slos.every((slo) => slo.state === 'unknown')).toBe(true);
  });
});

describe('readiness', () => {
  const healthyDeps = {
    pingDatabase: async () => ({ ok: true, latencyMs: 3 }),
    checkIndexes: async () => ({ vectorIndexPresent: true, textIndexPresent: true, appIndexesPresent: true }),
    queueAges: async () => ({ outboxMs: 1000, carrierJobsMs: 2000, shopifyJobsMs: 3000 }),
    model: async () => ({ status: 'ok' as const, warm: true, source: 'ai-worker' as const }),
    operations: () => [],
  };

  test('liveness is independent of dependencies', () => {
    expect(getLiveness()).toMatchObject({ status: 'ok' });
  });

  test('all checks ok reports ready', async () => {
    const report = await getReadiness(healthyDeps);
    expect(report).toMatchObject({ status: 'ready', httpStatus: 200 });
    expect(report.checks.database).toMatchObject({ status: 'ok', latencyMs: 3 });
    expect(report.checks.indexes).toMatchObject({ appIndexesPresent: true, vectorIndexPresent: true });
    expect(report.checks.jobs.status).toBe('ok');
  });

  test('database failure is not_ready with the error class only', async () => {
    const report = await getReadiness({
      ...healthyDeps,
      pingDatabase: async () => { throw new Error('mongodb+srv://user:pass@cluster.example down'); },
    });
    expect(report).toMatchObject({ status: 'not_ready', httpStatus: 503 });
    expect(report.checks.database).toMatchObject({ status: 'down', errorClass: 'Error' });
    expect(JSON.stringify(report)).not.toContain('pass@cluster');
  });

  test('missing indexes and breached queues degrade explicitly', async () => {
    const report = await getReadiness({
      ...healthyDeps,
      checkIndexes: async () => ({ vectorIndexPresent: false, textIndexPresent: true }),
      queueAges: async () => ({ outboxMs: 999_999, carrierJobsMs: 1, shopifyJobsMs: 1 }),
    });
    expect(report.status).toBe('degraded');
    expect(report.httpStatus).toBe(200);
    expect(report.checks.indexes).toMatchObject({ status: 'degraded', vectorIndexPresent: false });
    expect(report.checks.jobs.status).toBe('degraded');
    expect(report.slos.slos.find((slo) => slo.id === 'jobs.outbox_queue_age')?.state).toBe('breached');
  });

  test('configured-but-down model degrades while not-loaded in-process model does not', async () => {
    const down = await getReadiness({
      ...healthyDeps,
      model: async () => ({ status: 'degraded' as const, warm: false, source: 'ai-worker' as const }),
    });
    expect(down.status).toBe('degraded');
    const notLoaded = await getReadiness({
      ...healthyDeps,
      model: async () => ({ status: 'not_loaded' as const, warm: false, source: 'in-process' as const }),
    });
    expect(notLoaded.status).toBe('ready');
    expect(notLoaded.checks.model.status).toBe('not_loaded');
  });
});
