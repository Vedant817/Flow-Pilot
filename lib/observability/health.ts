import dbConnect from '@/lib/mongodb';
import { errorClass, getMetricsSnapshot, withSpan, type OperationMetric } from './telemetry';
import { evaluateSlos, SLO_DEFINITIONS, type QueueAges } from './slo';

export type CheckStatus = 'ok' | 'degraded' | 'down' | 'not_loaded';

export interface ReadinessDeps {
  pingDatabase?: () => Promise<{ ok: boolean; latencyMs: number }>;
  checkIndexes?: () => Promise<{ vectorIndexPresent: boolean; textIndexPresent: boolean; appIndexesPresent?: boolean }>;
  queueAges?: () => Promise<QueueAges>;
  model?: () => Promise<{ status: CheckStatus; warm: boolean; source: 'ai-worker' | 'in-process' }>;
  operations?: () => OperationMetric[];
  now?: () => number;
}

export interface ReadinessReport {
  status: 'ready' | 'degraded' | 'not_ready';
  httpStatus: 200 | 503;
  generatedAt: string;
  checks: {
    database: { status: 'ok' | 'down'; latencyMs: number; errorClass?: string };
    indexes: { status: 'ok' | 'degraded'; vectorIndexPresent: boolean; textIndexPresent: boolean; appIndexesPresent: boolean };
    jobs: { status: 'ok' | 'degraded'; queueAges: QueueAges };
    model: { status: CheckStatus; warm: boolean; source: 'ai-worker' | 'in-process' };
  };
  slos: ReturnType<typeof evaluateSlos>;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error('Health check timed out')), ms)),
  ]);
}

async function defaultPingDatabase(): Promise<{ ok: boolean; latencyMs: number }> {
  const started = Date.now();
  await withSpan('mongo.ping', { source: 'readiness' }, async () => {
    const conn = await dbConnect();
    await withTimeout(conn.connection.db!.command({ ping: 1 }), 3000);
  });
  return { ok: true, latencyMs: Date.now() - started };
}

async function defaultCheckIndexes(): Promise<{ vectorIndexPresent: boolean; textIndexPresent: boolean; appIndexesPresent: boolean }> {
  const conn = await dbConnect();
  // App critical indexes and retrieval indexes are verified independently:
  // the AI memory module pulls in the transformers runtime, whose import
  // must never poison the (pure Mongo) app-index check in serverless.
  const { verifyQueryIndexes } = await import('@/lib/db-indexes');
  const appIndexesPromise = verifyQueryIndexes(conn.connection.db!)
    .catch(() => ({ present: false }));
  const retrievalPromise = (async () => {
    try {
      const { verifyRetrievalIndexes } = await import('@/lib/ai/indexes');
      return await withSpan('mongo.indexes.check', { source: 'readiness' }, verifyRetrievalIndexes);
    } catch {
      return { vectorIndexPresent: false, textIndexPresent: false };
    }
  })();
  const [appIndexes, retrieval] = await Promise.all([appIndexesPromise, retrievalPromise]);
  return {
    vectorIndexPresent: retrieval.vectorIndexPresent,
    textIndexPresent: retrieval.textIndexPresent,
    appIndexesPresent: appIndexes.present,
  };
}

interface QueueSpec {
  collection: string;
  statuses: string[];
}

const QUEUE_SPECS: Record<keyof QueueAges, QueueSpec> = {
  outboxMs: { collection: 'outbox_events', statuses: ['pending', 'processing'] },
  carrierJobsMs: { collection: 'carrier_jobs', statuses: ['queued', 'processing'] },
  shopifyJobsMs: { collection: 'shopify_jobs', statuses: ['queued', 'processing'] },
};

async function oldestDueAgeMs(
  db: NonNullable<Awaited<ReturnType<typeof dbConnect>>['connection']['db']>,
  spec: QueueSpec,
  now: Date,
): Promise<number | null> {
  const doc = await db.collection(spec.collection).findOne(
    {
      status: { $in: spec.statuses },
      $or: [{ availableAt: { $exists: false } }, { availableAt: { $lte: now } }],
    },
    {
      sort: { availableAt: 1, createdAt: 1 },
      projection: { availableAt: 1, createdAt: 1 },
    },
  ) as { availableAt?: unknown; createdAt?: unknown } | null;
  if (!doc) return null;
  const reference = doc.availableAt instanceof Date && doc.availableAt <= now
    ? doc.availableAt
    : doc.createdAt instanceof Date
      ? doc.createdAt
      : doc.availableAt instanceof Date
        ? doc.availableAt
        : null;
  return reference ? Math.max(0, now.getTime() - reference.getTime()) : null;
}

export async function getQueueAges(): Promise<QueueAges> {
  return withSpan('jobs.queue_age.check', { source: 'readiness' }, async () => {
    const conn = await dbConnect();
    const db = conn.connection.db!;
    const now = new Date();
    const [outboxMs, carrierJobsMs, shopifyJobsMs] = await Promise.all([
      oldestDueAgeMs(db, QUEUE_SPECS.outboxMs, now),
      oldestDueAgeMs(db, QUEUE_SPECS.carrierJobsMs, now),
      oldestDueAgeMs(db, QUEUE_SPECS.shopifyJobsMs, now),
    ]);
    return { outboxMs, carrierJobsMs, shopifyJobsMs };
  });
}

async function defaultModelCheck(): Promise<{ status: CheckStatus; warm: boolean; source: 'ai-worker' | 'in-process' }> {
  const workerUrl = process.env.AI_WORKER_URL?.trim();
  if (workerUrl) {
    try {
      const response = await fetch(`${workerUrl.replace(/\/$/, '')}/health`, {
        signal: AbortSignal.timeout(1500),
        cache: 'no-store',
      });
      const body = await response.json().catch(() => null) as { ready?: unknown } | null;
      return {
        status: response.ok && body?.ready === true ? 'ok' : 'degraded',
        warm: response.ok && body?.ready === true,
        source: 'ai-worker',
      };
    } catch {
      return { status: 'degraded', warm: false, source: 'ai-worker' };
    }
  }
  const warm = (globalThis as { __flowpilotGeneratorWarm?: boolean }).__flowpilotGeneratorWarm === true;
  return { status: warm ? 'ok' : 'not_loaded', warm, source: 'in-process' };
}

function queueThreshold(id: string): number {
  return SLO_DEFINITIONS.find((definition) => definition.id === id)?.threshold ?? Number.POSITIVE_INFINITY;
}

export async function getReadiness(deps: ReadinessDeps = {}): Promise<ReadinessReport> {
  const now = deps.now ?? Date.now;
  const generatedAt = new Date(now()).toISOString();

  let database: ReadinessReport['checks']['database'] = { status: 'down', latencyMs: 0, errorClass: 'UnknownError' };
  try {
    const result = await (deps.pingDatabase ?? defaultPingDatabase)();
    database = {
      status: result.ok ? 'ok' : 'down',
      latencyMs: Math.round(result.latencyMs),
      ...(result.ok ? {} : { errorClass: 'PingFailed' }),
    };
  } catch (error) {
    database = { status: 'down', latencyMs: 0, errorClass: errorClass(error) };
  }

  const [indexResult, queueResult, modelResult] = await Promise.allSettled([
    (deps.checkIndexes ?? defaultCheckIndexes)(),
    (deps.queueAges ?? getQueueAges)(),
    (deps.model ?? defaultModelCheck)(),
  ]);

  const indexesValue = indexResult.status === 'fulfilled'
    ? indexResult.value
    : { vectorIndexPresent: false, textIndexPresent: false, appIndexesPresent: false };
  const appIndexesPresent = indexesValue.appIndexesPresent ??
    (indexesValue.vectorIndexPresent && indexesValue.textIndexPresent);
  const indexes: ReadinessReport['checks']['indexes'] = {
    status: indexesValue.vectorIndexPresent && indexesValue.textIndexPresent && appIndexesPresent ? 'ok' : 'degraded',
    vectorIndexPresent: indexesValue.vectorIndexPresent,
    textIndexPresent: indexesValue.textIndexPresent,
    appIndexesPresent,
  };

  const queueAges: QueueAges = queueResult.status === 'fulfilled'
    ? queueResult.value
    : { outboxMs: null, carrierJobsMs: null, shopifyJobsMs: null };
  const jobsStatus: 'ok' | 'degraded' = queueResult.status !== 'fulfilled' ||
    (queueAges.outboxMs !== null && queueAges.outboxMs > queueThreshold('jobs.outbox_queue_age')) ||
    (queueAges.carrierJobsMs !== null && queueAges.carrierJobsMs > queueThreshold('jobs.carrier_queue_age')) ||
    (queueAges.shopifyJobsMs !== null && queueAges.shopifyJobsMs > queueThreshold('jobs.shopify_queue_age'))
    ? 'degraded'
    : 'ok';

  const model: ReadinessReport['checks']['model'] = modelResult.status === 'fulfilled'
    ? modelResult.value
    : { status: 'degraded', warm: false, source: 'ai-worker' };

  const slos = evaluateSlos({
    operations: (deps.operations ?? (() => getMetricsSnapshot().operations))(),
    queueAges,
    generatedAt,
  });

  const degraded = indexes.status !== 'ok' ||
    jobsStatus !== 'ok' ||
    model.status === 'degraded' ||
    slos.status === 'degraded';
  const status: ReadinessReport['status'] = database.status === 'down'
    ? 'not_ready'
    : degraded
      ? 'degraded'
      : 'ready';

  return {
    status,
    httpStatus: status === 'not_ready' ? 503 : 200,
    generatedAt,
    checks: {
      database,
      indexes,
      jobs: { status: jobsStatus, queueAges },
      model,
    },
    slos,
  };
}

export function getLiveness(): { status: 'ok'; generatedAt: string; uptimeMs: number } {
  return {
    status: 'ok',
    generatedAt: new Date().toISOString(),
    uptimeMs: Math.round(process.uptime() * 1000),
  };
}
