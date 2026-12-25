import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';

export type TelemetryAttributeValue = string | number | boolean;
export type TelemetryAttributes = Record<string, TelemetryAttributeValue | null | undefined>;

export interface TelemetryContext {
  correlationId: string;
  traceId: string;
  spanId: string;
  source: string;
}

export interface SpanRecord {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  status: 'ok' | 'error';
  errorClass?: string;
  attributes: Record<string, TelemetryAttributeValue>;
}

export interface OperationMetric {
  operation: string;
  count: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  p95Ms: number | null;
}

export interface TelemetryConfig {
  serviceName: string;
  endpoint?: string;
  headers: Record<string, string>;
  exporter?: (span: SpanRecord) => Promise<unknown>;
  timeoutMs: number;
  consoleEnabled: boolean;
}

type FetchLike = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;

const ALLOWED_ATTRIBUTES = new Set([
  'operation', 'outcome', 'status', 'durationMs', 'orgId', 'capability', 'model',
  'provider', 'kind', 'source', 'tier', 'count', 'limit', 'attempts', 'queueAgeMs',
  'eventType', 'job', 'route', 'method', 'errorClass', 'correlationId', 'traceId',
  'failed', 'leaseLost', 'processed',
]);

const OPERATION_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const CORRELATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
const MAX_OPERATIONS = 128;
const MAX_DURATIONS = 512;

interface TelemetryState {
  metrics: Map<string, { count: number; errors: number; totalMs: number; maxMs: number; durations: number[] }>;
  pending: Set<Promise<unknown>>;
  config?: TelemetryConfig;
  registered: boolean;
}

declare global {
  var __flowpilotTelemetry: TelemetryState | undefined;
}

const state: TelemetryState = globalThis.__flowpilotTelemetry ?? (globalThis.__flowpilotTelemetry = {
  metrics: new Map(),
  pending: new Set(),
  registered: false,
});

const storage = new AsyncLocalStorage<TelemetryContext>();

function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

export function sanitizeOperation(value: string): string {
  return OPERATION_PATTERN.test(value) ? value : 'unknown';
}

export function errorClass(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(error.name)) return error.name;
  return 'UnknownError';
}

function scrubSensitiveText(value: string): string {
  return value
    .replace(/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*[^\s,;]+/gi, '[redacted]')
    .replace(/\bmongodb(?:\+srv)?:\/\/[^\s"']+/gi, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\+?\d[\d\s()-]{7,}\d/g, '[redacted-phone]');
}

export function sanitizeAttributes(
  input: TelemetryAttributes = {},
): Record<string, TelemetryAttributeValue> {
  const out: Record<string, TelemetryAttributeValue> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!ALLOWED_ATTRIBUTES.has(key) || value === null || value === undefined) continue;
    if (typeof value === 'string') {
      const cleaned = scrubSensitiveText(value).trim().slice(0, 160);
      if (cleaned) out[key] = cleaned;
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key] = Math.round(value * 1000) / 1000;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return out;
}

function parseTraceParent(value: string | null | undefined): { traceId: string; spanId: string } | null {
  if (!value) return null;
  const match = /^([0-9a-f]{32})-([0-9a-f]{16})-[01]$/.exec(value.trim().toLowerCase());
  if (!match || match[1].replaceAll('0', '') === '' || match[2].replaceAll('0', '') === '') return null;
  return { traceId: match[1], spanId: match[2] };
}

type HeaderSource = { get(name: string): string | null | undefined } | Record<string, string | string[] | undefined>;

function headerValue(headers: HeaderSource | undefined, name: string): string | null {
  if (!headers) return null;
  const fromGetter = (headers as { get?: unknown }).get;
  if (typeof fromGetter === 'function') {
    const value = (headers as { get(name: string): string | null }).get(name);
    return value ?? null;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const value = record[name] ?? record[name.toLowerCase()];
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

export function validCorrelationId(value: string | null | undefined): string {
  return value && CORRELATION_PATTERN.test(value) ? value : randomUUID();
}

export function createTelemetryContext(init: {
  headers?: HeaderSource;
  correlationId?: string;
  traceId?: string;
  parentSpanId?: string;
  source?: string;
  orgId?: string;
} = {}): TelemetryContext {
  const parent = storage.getStore();
  const traceparent = parseTraceParent(headerValue(init.headers, 'traceparent'));
  const traceId = init.traceId && /^[0-9a-f]{32}$/.test(init.traceId)
    ? init.traceId
    : traceparent?.traceId ?? parent?.traceId ?? newTraceId();
  return {
    correlationId: validCorrelationId(
      init.correlationId ?? headerValue(init.headers, 'x-correlation-id') ?? headerValue(init.headers, 'x-request-id'),
    ),
    traceId,
    spanId: init.parentSpanId ?? traceparent?.spanId ?? parent?.spanId ?? newSpanId(),
    source: sanitizeOperation(init.source ?? parent?.source ?? 'http'),
  };
}

export function runWithTelemetryContext<T>(init: Parameters<typeof createTelemetryContext>[0], fn: () => Promise<T>): Promise<T>;
export function runWithTelemetryContext<T>(init: Parameters<typeof createTelemetryContext>[0], fn: () => T): T;
export function runWithTelemetryContext<T>(
  init: Parameters<typeof createTelemetryContext>[0],
  fn: () => T | Promise<T>,
): T | Promise<T> {
  return storage.run(createTelemetryContext(init), fn);
}

export function getTelemetryContext(): TelemetryContext | undefined {
  return storage.getStore();
}

export function getCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId;
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!raw) return headers;
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const value = part.slice(idx + 1).trim();
    if (!key || !value) continue;
    try {
      headers[key] = decodeURIComponent(value);
    } catch {
      headers[key] = value;
    }
  }
  return headers;
}

export function getTelemetryConfig(): TelemetryConfig {
  if (state.config) return state.config;
  const tracesEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  const genericEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  let endpoint: string | undefined;
  if (tracesEndpoint) endpoint = tracesEndpoint;
  else if (genericEndpoint) {
    endpoint = genericEndpoint.endsWith('/v1/traces')
      ? genericEndpoint
      : `${genericEndpoint.replace(/\/$/, '')}/v1/traces`;
  }
  return {
    serviceName: process.env.OTEL_SERVICE_NAME?.trim() || 'flowpilot',
    endpoint,
    headers: parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
    timeoutMs: 1000,
    consoleEnabled: process.env.TELEMETRY_CONSOLE?.trim().toLowerCase() !== 'false',
  };
}

/** Explicit registration point used by Next instrumentation and tests. */
export function registerTelemetry(overrides: Partial<TelemetryConfig> = {}): { serviceName: string; exporter: string } {
  state.config = { ...getTelemetryConfig(), ...overrides };
  state.registered = true;
  return {
    serviceName: state.config.serviceName,
    exporter: state.config.exporter ? 'custom' : state.config.endpoint ? 'otlp-http' : 'none',
  };
}

export function resetTelemetryForTests(): void {
  state.metrics.clear();
  state.pending.clear();
  state.config = undefined;
  state.registered = false;
}

export function recordOperation(operation: string, durationMs: number, outcome: 'ok' | 'error'): void {
  const name = sanitizeOperation(operation);
  if (!state.metrics.has(name)) {
    if (state.metrics.size >= MAX_OPERATIONS && name !== 'unknown') {
      recordOperationInto('unknown', durationMs, outcome);
      return;
    }
    state.metrics.set(name, { count: 0, errors: 0, totalMs: 0, maxMs: 0, durations: [] });
  }
  recordOperationInto(name, durationMs, outcome);
}

function recordOperationInto(name: string, durationMs: number, outcome: 'ok' | 'error'): void {
  let metric = state.metrics.get(name);
  if (!metric) {
    metric = { count: 0, errors: 0, totalMs: 0, maxMs: 0, durations: [] };
    state.metrics.set(name, metric);
  }
  const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  metric.count += 1;
  if (outcome === 'error') metric.errors += 1;
  metric.totalMs += safeDuration;
  metric.maxMs = Math.max(metric.maxMs, safeDuration);
  if (metric.durations.length < MAX_DURATIONS) metric.durations.push(safeDuration);
  else metric.durations[(metric.count - 1) % MAX_DURATIONS] = safeDuration;
}

function percentile95(durations: number[]): number | null {
  if (!durations.length) return null;
  const sorted = [...durations].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}

export function getMetricsSnapshot(): { generatedAt: string; uptimeMs: number; operations: OperationMetric[] } {
  return {
    generatedAt: new Date().toISOString(),
    uptimeMs: Math.round(process.uptime() * 1000),
    operations: [...state.metrics.entries()]
      .map(([operation, metric]) => ({
        operation,
        count: metric.count,
        errors: metric.errors,
        totalMs: Math.round(metric.totalMs),
        maxMs: Math.round(metric.maxMs),
        p95Ms: percentile95(metric.durations) === null ? null : Math.round(percentile95(metric.durations)!),
      }))
      .sort((a, b) => a.operation.localeCompare(b.operation)),
  };
}

export function logEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  fields: TelemetryAttributes = {},
): Record<string, TelemetryAttributeValue> {
  const ctx = storage.getStore();
  const record: Record<string, TelemetryAttributeValue> = {
    timestamp: new Date().toISOString(),
    level,
    event: sanitizeOperation(event),
    service: getTelemetryConfig().serviceName,
    ...(ctx ? { correlationId: ctx.correlationId, traceId: ctx.traceId, spanId: ctx.spanId, source: ctx.source } : {}),
    ...sanitizeAttributes(fields),
  };
  if (!getTelemetryConfig().consoleEnabled) return record;
  try {
    if (level === 'error') console.error(JSON.stringify(record));
    else if (level === 'warn') console.warn(JSON.stringify(record));
    else console.info(JSON.stringify(record));
  } catch {
    // Logging must never break the business operation.
  }
  return record;
}

export function logError(event: string, error: unknown, fields: TelemetryAttributes = {}): void {
  logEvent('error', event, { ...fields, errorClass: errorClass(error) });
}

function otlpAttribute(key: string, value: TelemetryAttributeValue): { key: string; value: Record<string, unknown> } {
  if (typeof value === 'string') return { key, value: { stringValue: value } };
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  return { key, value: { intValue: String(Math.round(value)) } };
}

export function toOtlpPayload(span: SpanRecord, serviceName: string): Record<string, unknown> {
  return {
    resourceSpans: [{
      resource: {
        attributes: [
          otlpAttribute('service.name', serviceName),
          otlpAttribute('service.namespace', 'flowpilot'),
        ],
      },
      scopeSpans: [{
        scope: { name: 'flowpilot.telemetry', version: '1' },
        spans: [{
          traceId: span.traceId,
          spanId: span.spanId,
          ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
          name: span.name,
          kind: 1,
          startTimeUnixNano: span.startTimeUnixNano,
          endTimeUnixNano: span.endTimeUnixNano,
          attributes: [
            ...Object.entries(span.attributes).map(([key, value]) => otlpAttribute(key, value)),
            otlpAttribute('duration.ms', span.durationMs),
          ],
          ...(span.status === 'error'
            ? {
                status: { code: 2, message: span.errorClass ?? 'UnknownError' },
                events: [{
                  name: 'exception',
                  attributes: [otlpAttribute('exception.type', span.errorClass ?? 'UnknownError')],
                }],
              }
            : { status: { code: 1 } }),
        }],
      }],
    }],
  };
}

/** Best-effort OTLP/HTTP export. Never throws into the caller. */
export async function exportSpan(
  span: SpanRecord,
  config: TelemetryConfig = getTelemetryConfig(),
  fetchFn: FetchLike = fetch as FetchLike,
): Promise<boolean> {
  try {
    if (config.exporter) {
      await config.exporter(span);
      return true;
    }
    if (!config.endpoint) return false;
    const response = await fetchFn(config.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...config.headers },
      body: JSON.stringify(toOtlpPayload(span, config.serviceName)),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function flushTelemetry(): Promise<void> {
  await Promise.allSettled([...state.pending]);
}

function enqueueSpan(span: SpanRecord): void {
  const task = exportSpan(span).catch(() => undefined);
  state.pending.add(task);
  void task.finally(() => state.pending.delete(task));
}

/**
 * Run `fn` inside a child span. Telemetry/export failures are swallowed;
 * business errors are rethrown unchanged after being recorded by class only.
 */
export async function withSpan<T>(
  name: string,
  attributes: TelemetryAttributes,
  fn: () => Promise<T> | T,
): Promise<T> {
  const parent = storage.getStore();
  const safeName = sanitizeOperation(name);
  const context: TelemetryContext = {
    correlationId: parent?.correlationId ?? randomUUID(),
    traceId: parent?.traceId ?? newTraceId(),
    spanId: newSpanId(),
    source: parent?.source ?? 'system',
  };
  const startedAt = performance.now();
  const startNs = BigInt(Date.now()) * BigInt(1000000);
  let status: SpanRecord['status'] = 'ok';
  let caught: unknown;
  let hasCaught = false;
  try {
    return await storage.run(context, fn);
  } catch (error) {
    hasCaught = true;
    caught = error;
    status = 'error';
    throw error;
  } finally {
    const durationMs = Math.max(0, performance.now() - startedAt);
    const endNs = startNs + BigInt(Math.round(durationMs * 1000000));
    const span: SpanRecord = {
      name: safeName,
      traceId: context.traceId,
      spanId: context.spanId,
      ...(parent ? { parentSpanId: parent.spanId } : {}),
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      durationMs: Math.round(durationMs * 1000) / 1000,
      status,
      ...(hasCaught ? { errorClass: errorClass(caught) } : {}),
      attributes: sanitizeAttributes({
        ...attributes,
        durationMs: Math.round(durationMs),
        ...(hasCaught ? { errorClass: errorClass(caught), outcome: 'error' } : { outcome: 'ok' }),
      }),
    };
    recordOperation(safeName, durationMs, status === 'error' ? 'error' : 'ok');
    if (hasCaught) {
      logEvent('error', `${safeName}.failed`, { errorClass: span.errorClass, durationMs: Math.round(durationMs) });
    }
    enqueueSpan(span);
  }
}

export async function observeHttpRequest<T extends Response>(args: {
  headers: HeaderSource;
  operation: string;
  handler: () => Promise<T> | T;
}): Promise<T> {
  const ctx = createTelemetryContext({ headers: args.headers, source: 'http' });
  return storage.run(ctx, async () => {
    let status = 500;
    try {
      const handled = withSpan(sanitizeOperation(args.operation), { source: 'http' }, async () => {
        const response = await args.handler();
        status = response.status;
        return response;
      });
      const response = await handled;
      response.headers.set('x-correlation-id', ctx.correlationId);
      response.headers.set('x-trace-id', ctx.traceId);
      if (status >= 500) logEvent('error', 'http.request.failed', { operation: sanitizeOperation(args.operation), status });
      return response;
    } catch (error) {
      logError('http.request.failed', error, { operation: sanitizeOperation(args.operation), status });
      return new Response(JSON.stringify({ error: 'Internal error', correlationId: ctx.correlationId }), {
        status: 500,
        headers: {
          'content-type': 'application/json',
          'x-correlation-id': ctx.correlationId,
          'x-trace-id': ctx.traceId,
        },
      }) as T;
    }
  });
}
