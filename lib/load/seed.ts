import {
  CursorError,
  decodeCursor,
  encodeCursor,
  filterHash,
} from '@/lib/pagination/cursor';

export const SYNTHETIC_TENANT_PREFIX = 'synthetic-';
export const SYNTHETIC_EMAIL_DOMAIN = '@example.test';

export interface SyntheticInventoryItem {
  id: string;
  tenantId: string;
  sku: string;
  name: string;
  quantity: number;
  reservedQuantity: number;
  quarantinedQuantity: number;
}

export interface SyntheticOrderLine {
  sku: string;
  quantity: number;
  reservedQuantity: number;
  fulfilledQuantity: number;
  returnedQuantity: number;
  canceledQuantity: number;
}

export interface SyntheticOrder {
  id: string;
  tenantId: string;
  customerEmail: string;
  status: 'pending fulfillment' | 'partially fulfilled' | 'fulfilled' | 'canceled';
  lines: SyntheticOrderLine[];
  idempotencyKey: string;
}

export interface SyntheticOutboxEvent {
  id: string;
  tenantId: string;
  type: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  leaseOwner?: string;
  lockedUntil?: number;
  attempts: number;
  processedBy?: string;
}

export interface SyntheticDataset {
  seed: number;
  tenantIds: string[];
  inventory: SyntheticInventoryItem[];
  orders: SyntheticOrder[];
  outboxEvents: SyntheticOutboxEvent[];
}

/** mulberry32: small deterministic PRNG so certification runs are reproducible. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function syntheticTenantId(seed: number, index: number): string {
  return `${SYNTHETIC_TENANT_PREFIX}${seed}-${index}`;
}

export function createSyntheticDataset(opts: {
  seed: number;
  tenants: number;
  catalogSize: number;
  ordersPerTenant: number;
}): SyntheticDataset {
  const random = mulberry32(opts.seed);
  const tenantIds = Array.from({ length: opts.tenants }, (_, i) => syntheticTenantId(opts.seed, i));
  const inventory: SyntheticInventoryItem[] = [];
  const orders: SyntheticOrder[] = [];
  const outboxEvents: SyntheticOutboxEvent[] = [];

  for (const tenantId of tenantIds) {
    for (let i = 0; i < opts.catalogSize; i += 1) {
      inventory.push({
        id: `${tenantId}:sku-${i}`,
        tenantId,
        sku: `SKU-${String(i).padStart(5, '0')}`,
        name: `Synthetic item ${String(i).padStart(5, '0')}`,
        quantity: 50 + Math.floor(random() * 200),
        reservedQuantity: 0,
        quarantinedQuantity: 0,
      });
    }
    for (let orderIndex = 0; orderIndex < opts.ordersPerTenant; orderIndex += 1) {
      const skuIndex = Math.floor(random() * Math.max(1, opts.catalogSize));
      const sku = `SKU-${String(skuIndex).padStart(5, '0')}`;
      orders.push({
        id: `${tenantId}:order-${orderIndex}`,
        tenantId,
        customerEmail: `${tenantId}.customer${orderIndex}${SYNTHETIC_EMAIL_DOMAIN}`,
        status: 'pending fulfillment',
        lines: [{
          sku,
          quantity: 1 + Math.floor(random() * 3),
          reservedQuantity: 0,
          fulfilledQuantity: 0,
          returnedQuantity: 0,
          canceledQuantity: 0,
        }],
        idempotencyKey: `${tenantId}:load-order-${orderIndex}`,
      });
      outboxEvents.push({
        id: `${tenantId}:outbox-${orderIndex}`,
        tenantId,
        type: 'order.created',
        status: 'pending',
        attempts: 0,
      });
    }
  }
  return { seed: opts.seed, tenantIds, inventory, orders, outboxEvents };
}

export function assertSyntheticDataset(dataset: SyntheticDataset): void {
  for (const tenantId of dataset.tenantIds) {
    if (!tenantId.startsWith(SYNTHETIC_TENANT_PREFIX)) {
      throw new Error('Load-certification datasets must use synthetic tenant ids');
    }
  }
  for (const order of dataset.orders) {
    if (!order.tenantId.startsWith(SYNTHETIC_TENANT_PREFIX) ||
      !order.customerEmail.endsWith(SYNTHETIC_EMAIL_DOMAIN)) {
      throw new Error('Load-certification datasets must not contain production-like tenants or customers');
    }
  }
  for (const item of dataset.inventory) {
    if (!item.tenantId.startsWith(SYNTHETIC_TENANT_PREFIX)) {
      throw new Error('Load-certification datasets must not contain production-like tenants');
    }
  }
}

const inventoryKey = (tenantId: string, sku: string) => `${tenantId}\0${sku}`;

/**
 * In-memory stand-in for the canonical command semantics exercised by the
 * certification scenarios. Each mutating method performs its check-and-set
 * synchronously (mirroring a conditional/findOneAndUpdate command), so
 * concurrent async callers cannot interleave inside the critical section.
 */
export class SyntheticStore {
  readonly inventory = new Map<string, SyntheticInventoryItem>();
  readonly orders = new Map<string, SyntheticOrder>();
  readonly outbox: SyntheticOutboxEvent[] = [];
  readonly coupons = new Set<string>();
  queryVolume = 0;
  private readonly inventoryByTenant = new Map<string, SyntheticInventoryItem[]>();

  constructor(dataset: SyntheticDataset) {
    assertSyntheticDataset(dataset);
    for (const item of dataset.inventory) {
      this.inventory.set(inventoryKey(item.tenantId, item.sku), { ...item });
    }
    for (const order of dataset.orders) {
      this.orders.set(order.id, {
        ...order,
        lines: order.lines.map((line) => ({ ...line })),
      });
    }
    this.outbox.push(...dataset.outboxEvents.map((event) => ({ ...event })));
    for (const tenantId of dataset.tenantIds) {
      const items = [...this.inventory.values()]
        .filter((item) => item.tenantId === tenantId)
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      this.inventoryByTenant.set(tenantId, items);
    }
  }

  addInventory(item: SyntheticInventoryItem): void {
    this.inventory.set(inventoryKey(item.tenantId, item.sku), { ...item });
    const list = this.inventoryByTenant.get(item.tenantId) ?? [];
    list.push(item);
    list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    this.inventoryByTenant.set(item.tenantId, list);
  }

  inventoryByTenantSize(tenantId: string): number {
    this.queryVolume += 1;
    return this.inventoryByTenant.get(tenantId)?.length ?? 0;
  }

  getInventory(tenantId: string, sku: string): SyntheticInventoryItem | undefined {
    this.queryVolume += 1;
    return this.inventory.get(inventoryKey(tenantId, sku));
  }

  /** Atomic conditional reservation: succeeds only if available stock covers it. */
  reserve(tenantId: string, sku: string, quantity: number): boolean {
    this.queryVolume += 1;
    const item = this.inventory.get(inventoryKey(tenantId, sku));
    if (!item) return false;
    if (item.quantity - item.reservedQuantity - item.quarantinedQuantity < quantity) return false;
    item.reservedQuantity += quantity;
    return true;
  }

  release(tenantId: string, sku: string, quantity: number): boolean {
    this.queryVolume += 1;
    const item = this.inventory.get(inventoryKey(tenantId, sku));
    if (!item || item.reservedQuantity < quantity) return false;
    item.reservedQuantity -= quantity;
    return true;
  }

  getOrder(orderId: string): SyntheticOrder | undefined {
    this.queryVolume += 1;
    return this.orders.get(orderId);
  }

  /** Cancels every reserved-but-unfulfilled unit on the order and releases stock. */
  cancelUnfulfilled(orderId: string): number {
    this.queryVolume += 1;
    const order = this.orders.get(orderId);
    if (!order) return 0;
    let canceled = 0;
    for (const line of order.lines) {
      // Line reservedQuantity counts only units still reserved (not yet fulfilled).
      const units = Math.max(0, line.reservedQuantity);
      if (!units) continue;
      line.canceledQuantity += units;
      line.reservedQuantity -= units;
      canceled += units;
      const item = this.inventory.get(inventoryKey(order.tenantId, line.sku));
      if (item) item.reservedQuantity = Math.max(0, item.reservedQuantity - units);
    }
    if (canceled > 0) order.status = 'canceled';
    return canceled;
  }

  receiveReturn(orderId: string, sku: string, quantity: number): boolean {
    this.queryVolume += 1;
    const order = this.orders.get(orderId);
    const line = order?.lines.find((candidate) => candidate.sku === sku);
    if (!order || !line) return false;
    if (quantity <= 0 || line.returnedQuantity + quantity > line.fulfilledQuantity) return false;
    line.returnedQuantity += quantity;
    const item = this.inventory.get(inventoryKey(order.tenantId, sku));
    if (item) item.quantity += quantity;
    return true;
  }

  /** Lease-claim the oldest due event; a second worker cannot claim it. */
  claimNextOutbox(workerId: string, now = Date.now()): SyntheticOutboxEvent | null {
    this.queryVolume += 1;
    const event = this.outbox.find((candidate) =>
      (candidate.status === 'pending' || candidate.status === 'processing') &&
      (!candidate.lockedUntil || candidate.lockedUntil <= now));
    if (!event) return null;
    event.status = 'processing';
    event.leaseOwner = workerId;
    event.lockedUntil = now + 30_000;
    event.attempts += 1;
    return event;
  }

  completeOutbox(eventId: string, workerId: string): boolean {
    this.queryVolume += 1;
    const event = this.outbox.find((candidate) => candidate.id === eventId);
    if (!event || event.status !== 'processing' || event.leaseOwner !== workerId) return false;
    event.status = 'completed';
    event.processedBy = workerId;
    delete event.leaseOwner;
    delete event.lockedUntil;
    return true;
  }

  issueCoupon(tenantId: string, email: string, schemeId: string): boolean {
    this.queryVolume += 1;
    const key = `${tenantId}\0${email.toLowerCase()}\0${schemeId}`;
    if (this.coupons.has(key)) return false;
    this.coupons.add(key);
    return true;
  }

  queueDepths(): { outboxPending: number; outboxProcessing: number } {
    this.queryVolume += 1;
    return {
      outboxPending: this.outbox.filter((e) => e.status === 'pending').length,
      outboxProcessing: this.outbox.filter((e) => e.status === 'processing').length,
    };
  }

  /** Keyset page over the tenant catalog (same cursor contract as the API). */
  listInventoryPage(tenantId: string, opts: { limit: number; cursor?: string | null }): {
    items: SyntheticInventoryItem[];
    nextCursor: string | null;
  } {
    this.queryVolume += 1;
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit) || 25));
    const sort = [{ field: 'name', dir: 1 as const, type: 'string' as const }];
    const hash = filterHash({ filter: { orgId: tenantId }, sort });
    const all = this.inventoryByTenant.get(tenantId) ?? [];
    let start = 0;
    if (opts.cursor) {
      const cursor = decodeCursor(opts.cursor, hash);
      if (!cursor) throw new CursorError('Invalid cursor');
      start = all.findIndex((item) =>
        item.name > String(cursor.k[0]) ||
        (item.name === String(cursor.k[0]) && item.id > cursor.id));
      if (start < 0) start = all.length;
    }
    const pagePlus = all.slice(start, start + limit + 1);
    const items = pagePlus.slice(0, limit);
    const nextCursor = pagePlus.length > limit && items.length
      ? encodeCursor({ f: hash, k: [items[items.length - 1].name], id: items[items.length - 1].id })
      : null;
    return { items, nextCursor };
  }
}
