import type { OperationMetric } from './telemetry';

export type SloState = 'ok' | 'breached' | 'unknown';

export interface SloDefinition {
  id: string;
  owner: string;
  runbook: string;
  threshold: number;
  unit: string;
  description: string;
}

export interface SloResult extends SloDefinition {
  value: number | null;
  state: SloState;
}

export interface QueueAges {
  outboxMs: number | null;
  carrierJobsMs: number | null;
  shopifyJobsMs: number | null;
}

export const SLO_DEFINITIONS: SloDefinition[] = [
  {
    id: 'http.availability',
    owner: 'platform',
    runbook: '/docs/observability-runbook.md#http-availability',
    threshold: 1,
    unit: 'percent_errors',
    description: 'HTTP 5xx responses stay at or below 1% of observed HTTP operations.',
  },
  {
    id: 'http.latency_p95',
    owner: 'platform',
    runbook: '/docs/observability-runbook.md#http-latency',
    threshold: 1000,
    unit: 'ms',
    description: 'Observed HTTP operation p95 stays at or below 1000ms.',
  },
  {
    id: 'jobs.outbox_queue_age',
    owner: 'platform',
    runbook: '/docs/observability-runbook.md#outbox-queue-age',
    threshold: 300_000,
    unit: 'ms',
    description: 'Oldest due outbox event waits no more than 5 minutes.',
  },
  {
    id: 'jobs.carrier_queue_age',
    owner: 'integrations',
    runbook: '/docs/observability-runbook.md#carrier-queue-age',
    threshold: 900_000,
    unit: 'ms',
    description: 'Oldest due carrier label/notification job waits no more than 15 minutes.',
  },
  {
    id: 'jobs.shopify_queue_age',
    owner: 'integrations',
    runbook: '/docs/observability-runbook.md#shopify-queue-age',
    threshold: 900_000,
    unit: 'ms',
    description: 'Oldest due Shopify sync/recompute job waits no more than 15 minutes.',
  },
  {
    id: 'ai.copilot_error_rate',
    owner: 'ai-platform',
    runbook: '/docs/observability-runbook.md#ai-copilot-errors',
    threshold: 5,
    unit: 'percent_errors',
    description: 'Copilot answer failures stay at or below 5% of observed copilot operations.',
  },
  {
    id: 'ai.generation_latency_p95',
    owner: 'ai-platform',
    runbook: '/docs/observability-runbook.md#ai-generation-latency',
    threshold: 30_000,
    unit: 'ms',
    description: 'Model generation p95 stays at or below 30 seconds.',
  },
];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function operationsWithPrefix(operations: OperationMetric[], prefix: string): OperationMetric[] {
  return operations.filter((metric) => metric.operation === prefix || metric.operation.startsWith(`${prefix}.`));
}

function errorRate(operations: OperationMetric[]): number | null {
  const count = operations.reduce((sum, metric) => sum + metric.count, 0);
  if (!count) return null;
  const errors = operations.reduce((sum, metric) => sum + metric.errors, 0);
  return round2((errors / count) * 100);
}

function pooledP95(operations: OperationMetric[]): number | null {
  const values = operations.map((metric) => metric.p95Ms).filter((value): value is number => value !== null);
  if (!values.length) return null;
  return Math.max(...values);
}

function evaluate(definition: SloDefinition, value: number | null): SloResult {
  return {
    ...definition,
    value,
    state: value === null ? 'unknown' : value <= definition.threshold ? 'ok' : 'breached',
  };
}

export function evaluateSlos(input: {
  operations: OperationMetric[];
  queueAges: QueueAges;
  generatedAt?: string;
}): { generatedAt: string; status: 'ok' | 'degraded' | 'unknown'; slos: SloResult[] } {
  const http = operationsWithPrefix(input.operations, 'http');
  const copilot = operationsWithPrefix(input.operations, 'ai.copilot');
  const generation = operationsWithPrefix(input.operations, 'model.generate');
  const values: Record<string, number | null> = {
    'http.availability': errorRate(http),
    'http.latency_p95': pooledP95(http),
    'jobs.outbox_queue_age': input.queueAges.outboxMs,
    'jobs.carrier_queue_age': input.queueAges.carrierJobsMs,
    'jobs.shopify_queue_age': input.queueAges.shopifyJobsMs,
    'ai.copilot_error_rate': errorRate(copilot),
    'ai.generation_latency_p95': pooledP95(generation),
  };
  const slos = SLO_DEFINITIONS.map((definition) => evaluate(definition, values[definition.id] ?? null));
  return {
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    status: slos.some((slo) => slo.state === 'breached')
      ? 'degraded'
      : slos.every((slo) => slo.state === 'ok')
        ? 'ok'
        : 'unknown',
    slos,
  };
}
