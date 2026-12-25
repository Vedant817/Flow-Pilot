export function withDeadline<T>(operation: Promise<T>, signal?: AbortSignal, timeoutMs = 45_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => finish(() => reject(new Error('AI operation aborted')));
    const timer = setTimeout(() => finish(() => reject(new Error('AI operation timed out'))), timeoutMs);
    let settled = false;
    function finish(apply: () => void) {
      if (settled) return; settled = true;
      clearTimeout(timer); signal?.removeEventListener('abort', abort); apply();
    }
    operation.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function deadlineSignal(parent: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  if (parent?.aborted) abort(); else parent?.addEventListener('abort', abort, { once: true });
  return { signal: controller.signal, dispose: () => { clearTimeout(timer); parent?.removeEventListener('abort', abort); } };
}

interface Waiter {
  tenantId: string;
  grant: () => void;
}

/**
 * Bounded admission gate with optional per-tenant fairness: a global limit
 * caps total native executions, a per-tenant limit stops one workspace from
 * starving the queue, and per-tenant queue bounds reject overflow instead
 * of growing memory.
 */
export class InferenceGate {
  private active = 0;
  private waiting: Waiter[] = [];
  private activeByTenant = new Map<string, number>();
  constructor(
    private readonly limit = 1,
    private readonly queueLimit = 8,
    private readonly perTenantLimit: number = Number.POSITIVE_INFINITY,
  ) {}

  private tenantActive(tenantId: string): number {
    return this.activeByTenant.get(tenantId) ?? 0;
  }

  private tenantQueued(tenantId: string): number {
    return this.waiting.filter((w) => w.tenantId === tenantId).length;
  }

  async acquire(signal?: AbortSignal, tenantId = ''): Promise<() => void> {
    if (signal?.aborted) throw new Error('Inference aborted');
    if (this.active < this.limit && this.tenantActive(tenantId) < this.perTenantLimit) {
      this.active += 1;
      this.activeByTenant.set(tenantId, this.tenantActive(tenantId) + 1);
    } else {
      if (this.tenantQueued(tenantId) >= this.queueLimit) throw new Error('Inference capacity exhausted');
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          signal?.removeEventListener('abort', abort);
          this.activeByTenant.set(tenantId, this.tenantActive(tenantId) + 1);
          resolve();
        };
        const abort = () => {
          this.waiting = this.waiting.filter((value) => value.grant !== grant);
          reject(new Error('Queued inference aborted'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        this.waiting.push({ tenantId, grant });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeByTenant.set(tenantId, Math.max(0, this.tenantActive(tenantId) - 1));
      const nextIndex = this.waiting.findIndex((w) => this.tenantActive(w.tenantId) < this.perTenantLimit);
      if (nextIndex >= 0) {
        const [next] = this.waiting.splice(nextIndex, 1);
        next.grant();
      } else {
        this.active -= 1;
      }
    };
  }

  stats() {
    return {
      active: this.active,
      queued: this.waiting.length,
      capacity: this.limit,
      queueLimit: this.queueLimit,
      perTenantLimit: Number.isFinite(this.perTenantLimit) ? this.perTenantLimit : null,
      tenants: Object.fromEntries(this.activeByTenant),
    };
  }
}
