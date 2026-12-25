import {
  createSyntheticDataset,
  SyntheticStore,
  syntheticTenantId,
  type SyntheticDataset,
} from './seed';
import {
  evaluateBudgets,
  runConcurrent,
  summarizeSamples,
  type BudgetCheck,
  type LoadBudgets,
  type LoadMetricsSummary,
  type TaskSample,
} from './runner';

export interface ScenarioReport {
  name: string;
  passed: boolean;
  invariants: Record<string, boolean>;
  metrics: LoadMetricsSummary;
  budgets: BudgetCheck[];
}

export interface LoadCertificationReport {
  generatedAt: string;
  mode: 'synthetic-in-memory';
  seed: number;
  passed: boolean;
  claimBoundary: string;
  scenarios: ScenarioReport[];
}

const tick = () => Promise.resolve();

function finishScenario(
  name: string,
  invariants: Record<string, boolean>,
  metrics: LoadMetricsSummary,
  budgets?: LoadBudgets,
): ScenarioReport {
  const checks = evaluateBudgets(metrics, budgets);
  return {
    name,
    passed: Object.values(invariants).every(Boolean) && checks.every((check) => check.passed),
    invariants,
    metrics,
    budgets: checks,
  };
}

async function lastUnitContention(store: SyntheticStore, seed: number, concurrency: number): Promise<ScenarioReport> {
  const tenantId = syntheticTenantId(seed, 0);
  store.addInventory({
    id: `${tenantId}:hero-sku`,
    tenantId,
    sku: 'HERO-1',
    name: 'Hero SKU',
    quantity: 1,
    reservedQuantity: 0,
    quarantinedQuantity: 0,
  });
  const workers = concurrency * 8;
  const { results, metrics } = await runConcurrent<boolean>({
    operation: 'inventory.reserve_last_unit',
    concurrency,
    queryVolume: () => store.queryVolume,
    queueDepth: () => store.getInventory(tenantId, 'HERO-1')?.reservedQuantity ?? 0,
    tasks: Array.from({ length: workers }, () => async () => {
      await tick();
      return store.reserve(tenantId, 'HERO-1', 1);
    }),
  });
  const item = store.getInventory(tenantId, 'HERO-1')!;
  const successes = results.filter((result) => result.status === 'fulfilled' && result.value).length;
  return finishScenario('last-unit-contention', {
    exactlyOneSuccess: successes === 1,
    reservedNeverExceedsStock: item.reservedQuantity === 1 && item.reservedQuantity <= item.quantity,
    allWorkersSettled: results.every((result) => result.status === 'fulfilled'),
  }, metrics);
}

async function concurrentReturnAndCancel(
  store: SyntheticStore,
  dataset: SyntheticDataset,
  seed: number,
  concurrency: number,
): Promise<ScenarioReport> {
  const tenantId = syntheticTenantId(seed, 0);
  const orders = dataset.orders.filter((order) => order.tenantId === tenantId).slice(0, 40);
  const tasks: Array<(signal: AbortSignal) => Promise<boolean>> = [];
  for (const order of orders) {
    const line = order.lines[0];
    const stored = store.getOrder(order.id)!;
    // Seed a fulfilled+reserved line directly: 1 fulfilled (returnable), 1 reserved (cancellable).
    stored.lines[0].fulfilledQuantity = 1;
    stored.lines[0].reservedQuantity = 1;
    const item = store.getInventory(tenantId, line.sku)!;
    item.reservedQuantity += 1;
    tasks.push(async () => {
      await tick();
      return store.cancelUnfulfilled(order.id) > 0;
    });
    tasks.push(async () => {
      await tick();
      return store.receiveReturn(order.id, line.sku, 1);
    });
  }
  const { results, metrics } = await runConcurrent<boolean>({
    operation: 'orders.return_cancel_race',
    concurrency,
    queryVolume: () => store.queryVolume,
    tasks,
  });
  const invariants = {
    allRacesSettled: results.every((result) => result.status === 'fulfilled'),
    cancellationsApplied: orders.every((order) => (store.getOrder(order.id)?.lines[0].canceledQuantity ?? 0) === 1),
    returnsApplied: orders.every((order) => (store.getOrder(order.id)?.lines[0].returnedQuantity ?? 0) === 1),
    lineQuantitiesConsistent: orders.every((order) => {
      const line = store.getOrder(order.id)!.lines[0];
      return line.returnedQuantity <= line.fulfilledQuantity &&
        line.canceledQuantity + line.fulfilledQuantity <= line.quantity + 1 &&
        line.reservedQuantity === 0;
    }),
  };
  return finishScenario('concurrent-return-cancel', invariants, metrics);
}

async function issuanceAndOutboxRace(
  store: SyntheticStore,
  seed: number,
  concurrency: number,
): Promise<ScenarioReport> {
  const tenantId = syntheticTenantId(seed, 0);
  const duplicateIssues = await runConcurrent<boolean>({
    operation: 'promotions.issue_coupon',
    concurrency,
    queryVolume: () => store.queryVolume,
    tasks: Array.from({ length: concurrency * 4 }, () => async () => {
      await tick();
      return store.issueCoupon(tenantId, 'duplicate@example.test', 'scheme-load');
    }),
  });
  const issuedCount = duplicateIssues.results.filter((r) => r.status === 'fulfilled' && r.value).length;

  // Two drain passes racing on the same leased queue: each event must be
  // claimed and completed exactly once.
  const drainWorkers = Array.from({ length: Math.min(8, concurrency) }, (_, index) => `worker-${index}`);
  const { results, metrics } = await runConcurrent<number>({
    operation: 'outbox.process_once',
    concurrency,
    queryVolume: () => store.queryVolume,
    queueDepth: () => store.queueDepths().outboxPending + store.queueDepths().outboxProcessing,
    tasks: drainWorkers.map((workerId) => async () => {
      let completed = 0;
      for (let guard = 0; guard < 10_000; guard += 1) {
        await tick();
        const event = store.claimNextOutbox(workerId);
        if (!event) break;
        if (store.completeOutbox(event.id, workerId)) completed += 1;
      }
      return completed;
    }),
  });
  const processedTotal = results.reduce((sum, result) => sum + (result.status === 'fulfilled' ? result.value ?? 0 : 0), 0);
  const depths = store.queueDepths();
  return finishScenario('issuance-outbox-race', {
    couponIssuedExactlyOnce: issuedCount === 1,
    outboxDrained: depths.outboxPending === 0 && depths.outboxProcessing === 0,
    outboxProcessedExactlyOnce: processedTotal === store.outbox.length,
    everyEventCompletedOnce: store.outbox.every((event) => event.status === 'completed' && Boolean(event.processedBy)),
  }, metrics);
}

async function largeCatalogPagination(
  store: SyntheticStore,
  seed: number,
  concurrency: number,
): Promise<ScenarioReport> {
  const tenantId = syntheticTenantId(seed, 1);
  const startedAt = Date.now();
  const rssStart = process.memoryUsage().rss;
  const queryStart = store.queryVolume;
  const samples: TaskSample[] = [];
  const visited = new Set<string>();
  const pageSize = 100;
  let cursor: string | null = null;
  let pages = 0;
  let maxPageSize = 0;
  // Deep cursor walk: pages are inherently sequential, so concurrency is
  // exercised by the scenario suite around this walk, not inside it.
  void concurrency;
  for (;;) {
    const pageStarted = performance.now();
    const page = store.listInventoryPage(tenantId, { limit: pageSize, cursor });
    samples.push({
      operation: 'inventory.list_page',
      durationMs: performance.now() - pageStarted,
      outcome: 'ok',
    });
    pages += 1;
    maxPageSize = Math.max(maxPageSize, page.items.length);
    for (const item of page.items) visited.add(item.id);
    cursor = page.nextCursor;
    if (!cursor) break;
    if (pages > 10_000) break;
  }
  const expected = store.inventoryByTenantSize(tenantId);
  const metrics = summarizeSamples({
    operation: 'inventory.list_page',
    samples,
    startedAt,
    endedAt: Date.now(),
    queryVolume: store.queryVolume - queryStart,
    rssStartBytes: rssStart,
    rssEndBytes: process.memoryUsage().rss,
  });
  return finishScenario('large-catalog-pagination', {
    visitedEveryItemExactlyOnce: visited.size === expected,
    pagesBounded: pages === Math.ceil(expected / pageSize),
    pageSizeBounded: maxPageSize <= pageSize,
  }, metrics);
}

async function tenantIsolation(
  store: SyntheticStore,
  seed: number,
  concurrency: number,
): Promise<ScenarioReport> {
  const tenantA = syntheticTenantId(seed, 0);
  const tenantB = syntheticTenantId(seed, 1);
  for (const tenantId of [tenantA, tenantB]) {
    store.addInventory({
      id: `${tenantId}:shared-sku`,
      tenantId,
      sku: 'SHARED-1',
      name: 'Shared SKU',
      quantity: 1000,
      reservedQuantity: 0,
      quarantinedQuantity: 0,
    });
  }
  const { results, metrics } = await runConcurrent<boolean>({
    operation: 'inventory.reserve_tenant_scoped',
    concurrency,
    queryVolume: () => store.queryVolume,
    tasks: Array.from({ length: concurrency * 2 }, (_, index) => async () => {
      await tick();
      return store.reserve(index % 2 === 0 ? tenantA : tenantB, 'SHARED-1', 1);
    }),
  });
  const a = store.getInventory(tenantA, 'SHARED-1')!;
  const b = store.getInventory(tenantB, 'SHARED-1')!;
  return finishScenario('multi-tenant-isolation', {
    allReservationsSettled: results.every((result) => result.status === 'fulfilled'),
    tenantAWithinStock: a.reservedQuantity <= a.quantity,
    tenantBWithinStock: b.reservedQuantity <= b.quantity,
    reservationsSplitByTenant: a.reservedQuantity === concurrency && b.reservedQuantity === concurrency,
  }, metrics);
}

export async function runLoadCertification(opts: {
  seed?: number;
  tenants?: number;
  catalogSize?: number;
  ordersPerTenant?: number;
  concurrency?: number;
  budgets?: LoadBudgets;
}): Promise<LoadCertificationReport> {
  const seed = opts.seed ?? 42;
  const dataset = createSyntheticDataset({
    seed,
    tenants: Math.max(2, opts.tenants ?? 3),
    catalogSize: Math.max(100, opts.catalogSize ?? 1000),
    ordersPerTenant: Math.max(10, opts.ordersPerTenant ?? 50),
  });
  const store = new SyntheticStore(dataset);
  const concurrency = Math.max(1, Math.min(256, opts.concurrency ?? 16));

  const scenarios: ScenarioReport[] = [];
  scenarios.push(await lastUnitContention(store, seed, concurrency));
  scenarios.push(await concurrentReturnAndCancel(store, dataset, seed, concurrency));
  scenarios.push(await issuanceAndOutboxRace(store, seed, concurrency));
  scenarios.push(await tenantIsolation(store, seed, concurrency));
  scenarios.push(await largeCatalogPagination(store, seed, concurrency));

  return {
    generatedAt: new Date().toISOString(),
    mode: 'synthetic-in-memory',
    seed,
    passed: scenarios.every((scenario) => scenario.passed),
    claimBoundary:
      'Synthetic in-memory execution of canonical command semantics. This does not certify ' +
      'production Mongo, network, or provider latency; use --url HTTP mode against a staging ' +
      'deployment for deployment-level numbers.',
    scenarios,
  };
}
