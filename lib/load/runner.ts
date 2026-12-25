export type TaskOutcome = 'ok' | 'error' | 'timeout';

export interface TaskSample {
  operation: string;
  durationMs: number;
  outcome: TaskOutcome;
  errorClass?: string;
}

export interface TaskResult<T> {
  status: 'fulfilled' | 'rejected' | 'timeout';
  value?: T;
  errorClass?: string;
  durationMs: number;
}

export interface LoadMetricsSummary {
  operation: string;
  count: number;
  errors: number;
  timeouts: number;
  errorRatePct: number;
  timeoutRatePct: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
  durationMs: number;
  throughputPerSecond: number;
  queryVolume: number;
  queueDepth: { start: number | null; end: number | null; max: number | null };
  memory: {
    rssStartBytes: number;
    rssEndBytes: number;
    rssIncreaseBytes: number;
  };
}

export interface LoadBudgets {
  p95Ms: number;
  errorRatePct: number;
  timeoutRatePct: number;
  maxRssIncreaseBytes: number;
}

export const DEFAULT_LOAD_BUDGETS: LoadBudgets = {
  p95Ms: 1000,
  errorRatePct: 1,
  timeoutRatePct: 1,
  maxRssIncreaseBytes: 256 * 1024 * 1024,
};

export interface BudgetCheck {
  metric: string;
  value: number | null;
  threshold: number;
  passed: boolean;
}

type MemorySampler = () => number;

function defaultMemorySampler(): number {
  return process.memoryUsage().rss;
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function summarizeSamples(args: {
  operation: string;
  samples: TaskSample[];
  startedAt: number;
  endedAt: number;
  queryVolume: number;
  queueDepth?: { start: number | null; end: number | null; max: number | null };
  rssStartBytes: number;
  rssEndBytes: number;
}): LoadMetricsSummary {
  const durations = args.samples.map((sample) => sample.durationMs);
  const errors = args.samples.filter((sample) => sample.outcome === 'error').length;
  const timeouts = args.samples.filter((sample) => sample.outcome === 'timeout').length;
  const durationMs = Math.max(1, args.endedAt - args.startedAt);
  const count = args.samples.length;
  return {
    operation: args.operation,
    count,
    errors,
    timeouts,
    errorRatePct: count ? Math.round((errors / count) * 10000) / 100 : 0,
    timeoutRatePct: count ? Math.round((timeouts / count) * 10000) / 100 : 0,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    p99Ms: percentile(durations, 99),
    maxMs: durations.length ? Math.max(...durations) : null,
    durationMs,
    throughputPerSecond: Math.round((count / (durationMs / 1000)) * 100) / 100,
    queryVolume: args.queryVolume,
    queueDepth: args.queueDepth ?? { start: null, end: null, max: null },
    memory: {
      rssStartBytes: args.rssStartBytes,
      rssEndBytes: args.rssEndBytes,
      rssIncreaseBytes: args.rssEndBytes - args.rssStartBytes,
    },
  };
}

export function evaluateBudgets(metrics: LoadMetricsSummary, budgets: LoadBudgets = DEFAULT_LOAD_BUDGETS): BudgetCheck[] {
  const check = (metric: string, value: number | null, threshold: number): BudgetCheck => ({
    metric,
    value,
    threshold,
    passed: value !== null && value <= threshold,
  });
  return [
    check('p95Ms', metrics.p95Ms, budgets.p95Ms),
    check('errorRatePct', metrics.errorRatePct, budgets.errorRatePct),
    check('timeoutRatePct', metrics.timeoutRatePct, budgets.timeoutRatePct),
    check('rssIncreaseBytes', metrics.memory.rssIncreaseBytes, budgets.maxRssIncreaseBytes),
  ];
}

async function runTask<T>(
  task: (signal: AbortSignal) => Promise<T> | T,
  timeoutMs: number,
): Promise<TaskResult<T>> {
  const controller = new AbortController();
  const startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Load task timed out'));
    }, timeoutMs);
  });
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => task(controller.signal)),
      timeout,
    ]);
    return { status: 'fulfilled', value, durationMs: performance.now() - startedAt };
  } catch (error) {
    const timedOut = controller.signal.aborted;
    return {
      status: timedOut ? 'timeout' : 'rejected',
      errorClass: error instanceof Error ? error.name : 'UnknownError',
      durationMs: performance.now() - startedAt,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Bounded-concurrency task runner with per-task timeouts and metric capture.
 * Results preserve input order. A timed-out task is aborted via signal, but
 * a task that ignores its signal may still settle later; scenarios use only
 * short, cooperating tasks.
 */
export async function runConcurrent<T>(args: {
  operation: string;
  tasks: ReadonlyArray<(signal: AbortSignal) => Promise<T> | T>;
  concurrency?: number;
  timeoutMs?: number;
  queryVolume?: () => number;
  queueDepth?: () => number;
  memorySampler?: MemorySampler;
}): Promise<{ results: TaskResult<T>[]; metrics: LoadMetricsSummary }> {
  const concurrency = Math.max(1, Math.min(256, Math.floor(args.concurrency ?? 16) || 16));
  const timeoutMs = Math.max(1, args.timeoutMs ?? 5000);
  const sampleMemory = args.memorySampler ?? defaultMemorySampler;
  const queryVolumeStart = args.queryVolume?.() ?? 0;
  const queueStart = args.queueDepth?.() ?? null;
  let queueMax = queueStart;
  const rssStart = sampleMemory();
  const startedAt = Date.now();
  const samples: TaskSample[] = [];
  const results: TaskResult<T>[] = new Array(args.tasks.length);
  let nextIndex = 0;

  const observeQueue = () => {
    if (!args.queueDepth) return;
    const depth = args.queueDepth();
    queueMax = queueMax === null ? depth : Math.max(queueMax, depth);
  };

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= args.tasks.length) return;
      const result = await runTask(args.tasks[index], timeoutMs);
      results[index] = result;
      samples.push({
        operation: args.operation,
        durationMs: result.durationMs,
        outcome: result.status === 'fulfilled' ? 'ok' : result.status === 'timeout' ? 'timeout' : 'error',
        ...(result.errorClass ? { errorClass: result.errorClass } : {}),
      });
      observeQueue();
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, args.tasks.length)) }, () => worker()));
  const endedAt = Date.now();
  const metrics = summarizeSamples({
    operation: args.operation,
    samples,
    startedAt,
    endedAt,
    queryVolume: Math.max(0, (args.queryVolume?.() ?? queryVolumeStart) - queryVolumeStart),
    queueDepth: {
      start: queueStart,
      end: args.queueDepth?.() ?? null,
      max: queueMax,
    },
    rssStartBytes: rssStart,
    rssEndBytes: sampleMemory(),
  });
  return { results, metrics };
}

type FetchLike = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number }>;

/** HTTP variant used by the certification CLI against a running deployment. */
export async function runHttpChecks(args: {
  url: string;
  requests: number;
  concurrency?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetchFn?: FetchLike;
}): Promise<{ results: TaskResult<boolean>[]; metrics: LoadMetricsSummary }> {
  const fetchFn = args.fetchFn ?? fetch;
  const tasks = Array.from({ length: args.requests }, () => async (signal: AbortSignal) => {
    const response = await fetchFn(args.url, { signal, headers: args.headers, cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return true;
  });
  return runConcurrent<boolean>({
    operation: 'http.health',
    tasks,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
  });
}
