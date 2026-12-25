/** @jest-environment node */
jest.unmock('mongodb');

import { randomBytes } from 'node:crypto';
import {
  AdapterConfigurationError,
  AdapterSchemaError,
  assertAdapterScopes,
  assertSafeAdapterEndpoint,
  convertMoney,
  convertQuantity,
  decryptAdapterSecret,
  drainAdapterJobs,
  encryptAdapterSecret,
  enqueueAdapterJob,
  FakeAdapterProvider,
  loadAdapterCredential,
  normalizeInstant,
  parseAdapterDto,
  processAdapterWebhook,
  processNextAdapterJob,
  ProviderRateLimitError,
  reconcileAdapterJobs,
  requeueAdapterJob,
  resolveMapping,
  rotateAdapterCredentialSecrets,
  saveAdapterCredential,
  signAdapterWebhook,
  applyStockDto,
  applyShipmentDto,
  upsertMapping,
  verifyAdapterWebhook,
  decideSyncAction,
} from '../lib/adapters';

type Doc = Record<string, any>;

function compareValue(a: unknown, b: unknown): number {
  const av = a instanceof Date ? a.getTime() : a;
  const bv = b instanceof Date ? b.getTime() : b;
  if (typeof av === 'number' && typeof bv === 'number') return av - bv;
  return String(av).localeCompare(String(bv));
}

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$and') return (expected as Doc[]).every((clause) => matches(doc, clause));
    if (key === '$or') return (expected as Doc[]).some((clause) => matches(doc, clause));
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$in' in expected) return (expected.$in as unknown[]).some((v) => String(v) === String(actual));
      if ('$lte' in expected) return actual !== undefined && compareValue(actual, expected.$lte) <= 0;
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
      if ('$regex' in expected) return new RegExp(String(expected.$regex)).test(String(actual ?? ''));
      return false;
    }
    if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
    return actual === expected;
  });
}

function applyUpdate(doc: Doc, update: Doc): void {
  for (const [key, value] of Object.entries(update.$set ?? {})) {
    if (value !== undefined) doc[key] = value;
  }
  for (const key of Object.keys(update.$unset ?? {})) delete doc[key];
  for (const [key, value] of Object.entries(update.$inc ?? {})) {
    doc[key] = (Number(doc[key] ?? 0) + Number(value));
  }
}

class FakeCollection {
  docs: Doc[] = [];
  private seq = 0;
  async findOne(filter: Doc = {}): Promise<Doc | null> {
    return this.docs.find((doc) => matches(doc, filter)) ?? null;
  }
  async insertOne(doc: Doc): Promise<unknown> {
    if (!doc._id) doc._id = `id-${++this.seq}`;
    this.docs.push(doc);
    return { insertedId: doc._id };
  }
  async updateOne(filter: Doc, update: Doc, options: Doc = {}): Promise<unknown> {
    const doc = this.docs.find((candidate) => matches(candidate, filter));
    if (!doc) {
      if (options.upsert) {
        const created: Doc = { ...filter, ...(update.$set ?? {}) };
        return this.insertOne(created).then(() => ({ modifiedCount: 1, upsertedCount: 1 }));
      }
      return { modifiedCount: 0 };
    }
    applyUpdate(doc, update);
    return { modifiedCount: 1 };
  }
  async findOneAndUpdate(filter: Doc, update: Doc, options: Doc = {}): Promise<Doc | null> {
    const candidates = this.docs.filter((doc) => matches(doc, filter));
    candidates.sort((a, b) => compareValue(a.createdAt ?? 0, b.createdAt ?? 0));
    const doc = candidates[0];
    if (!doc) return null;
    applyUpdate(doc, update);
    return doc;
  }
  find(filter: Doc = {}) {
    const docs = this.docs.filter((doc) => matches(doc, filter));
    return { toArray: async () => docs };
  }
  async countDocuments(filter: Doc = {}): Promise<number> {
    return this.docs.filter((doc) => matches(doc, filter)).length;
  }
}

class FakeDb {
  private collections = new Map<string, FakeCollection>();
  collection(name: string): FakeCollection {
    let col = this.collections.get(name);
    if (!col) {
      col = new FakeCollection();
      this.collections.set(name, col);
    }
    return col;
  }
}

const canonicalKey = () => randomBytes(32).toString('base64');
const jsonPayload = (externalId: string) => ({ externalId, objectType: 'product' });

describe('adapter DTOs', () => {
  test('converts quantities and money with recorded lineage', async () => {
    expect(convertQuantity({ quantity: 2, from: 'kg', to: 'g' })).toBe(2000);
    expect(convertQuantity({ quantity: 2, from: 'dozen', to: 'each' })).toBe(24);
    expect(() => convertQuantity({ quantity: 1, from: 'box', to: 'each' })).toThrow(/packSize/);
    expect(convertQuantity({ quantity: 2, from: 'box', to: 'each', packSize: 6 })).toBe(12);
    expect(convertMoney({ amountMinor: 100, currency: 'USD' }, 'INR', 83.25)).toEqual({
      amountMinor: 8325, currency: 'INR',
    });
    expect(() => convertMoney({ amountMinor: 100, currency: 'USD' }, 'INR')).toThrow(/FX rate/);

    const dto = parseAdapterDto('stock', {
      schemaVersion: 1,
      externalId: 'ext-sku-1',
      quantity: 2.5,
      unit: 'kg',
      recordedAt: '2026-11-25T10:00:00',
      timezone: 'Asia/Kolkata',
    }, { providerId: 'erp', workspaceId: 'org_a' });
    expect(dto).toMatchObject({
      objectType: 'stock',
      baseQuantity: 2500,
      baseUnit: 'g',
      recordedAt: '2026-11-25T04:30:00.000Z',
    });
    if (dto.objectType === 'stock') {
      expect(dto.lineage.conversions).toContain('2.5 kg -> 2500 g');
    }
    expect(normalizeInstant('2026-11-25T10:00:00Z', 'at')).toBe('2026-11-25T10:00:00.000Z');
    expect(() => normalizeInstant('2026-11-25T10:00:00', 'at')).toThrow(/timezone/);
  });

  test('rejects future schema versions instead of guessing', () => {
    expect(() => parseAdapterDto('product', {
      schemaVersion: 2,
      externalId: 'p1',
      name: 'Widget',
      quantity: 1,
      unit: 'each',
      updatedAt: '2026-11-25T00:00:00Z',
    }, { providerId: 'erp', workspaceId: 'org_a' })).toThrow(AdapterSchemaError);
  });

  test('conflict decisions never silently overwrite equal-revision divergence', () => {
    expect(decideSyncAction({ objectType: 'product', localExists: false })).toBe('create');
    expect(decideSyncAction({
      objectType: 'product', localExists: true,
      localUpdatedAt: '2026-11-25T00:00:00Z', remoteUpdatedAt: '2026-11-25T00:00:00Z',
      localHash: 'a', remoteHash: 'b',
    })).toBe('conflict');
    expect(decideSyncAction({
      objectType: 'product', localExists: true,
      localUpdatedAt: '2026-11-25T00:00:00Z', remoteUpdatedAt: '2026-11-26T00:00:00Z',
      localHash: 'a', remoteHash: 'b',
    })).toBe('update');
  });
});

describe('adapter credentials and endpoint security', () => {
  test('encrypts per-workspace secrets, scopes them, and rotates keys', async () => {
    const db = new FakeDb();
    const key1 = canonicalKey();
    const key2 = canonicalKey();
    await saveAdapterCredential(db as never, {
      orgId: 'org_a',
      providerId: 'erp',
      externalAccountId: 'acct-1',
      endpointUrl: 'https://erp.example.test/api',
      scopes: ['products:read', 'stock:write'],
      apiSecret: 'api-secret-value',
      webhookSecret: 'hook-secret-value',
      connectedBy: 'user-1',
      key: key1,
    });
    const loaded = await loadAdapterCredential(db as never, { orgId: 'org_a', providerId: 'erp', keys: [key1] });
    expect(loaded?.apiSecret).toBe('api-secret-value');
    expect(loaded?.webhookSecret).toBe('hook-secret-value');
    expect(loaded?.scopes).toEqual(['products:read', 'stock:write']);
    await expect(loadAdapterCredential(db as never, { orgId: 'org_b', providerId: 'erp', keys: [key1] }))
      .resolves.toBeNull();

    const encrypted = encryptAdapterSecret('workspace-bound', { orgId: 'org_a', providerId: 'erp', purpose: 'api', key: key1 });
    expect(() => decryptAdapterSecret(encrypted, { orgId: 'org_b', providerId: 'erp', purpose: 'api', key: key1 })).toThrow();
    expect(() => assertAdapterScopes(['products:read'], 'stock:write')).toThrow(/missing required scope/);

    await rotateAdapterCredentialSecrets(db as never, { orgId: 'org_a', providerId: 'erp', keys: [key1], newKey: key2 });
    const rotated = await loadAdapterCredential(db as never, { orgId: 'org_a', providerId: 'erp', keys: [key2] });
    expect(rotated?.apiSecret).toBe('api-secret-value');
    await expect(loadAdapterCredential(db as never, { orgId: 'org_a', providerId: 'erp', keys: [key1] }))
      .rejects.toThrow();
  });

  test('SSRF guard rejects private resolutions and non-HTTPS endpoints', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34' }];
    const privateLookup = async () => [{ address: '10.0.0.5' }];
    await expect(assertSafeAdapterEndpoint('https://erp.example.test/api', { lookupFn: publicLookup }))
      .resolves.toBeInstanceOf(URL);
    await expect(assertSafeAdapterEndpoint('https://erp.example.test/api', { lookupFn: privateLookup }))
      .rejects.toThrow(/non-public/);
    await expect(assertSafeAdapterEndpoint('http://erp.example.test/api', { lookupFn: publicLookup }))
      .rejects.toThrow(/HTTPS/);
    await expect(assertSafeAdapterEndpoint('https://169.254.169.254/latest', { lookupFn: publicLookup }))
      .rejects.toThrow(/non-public/);
    await expect(assertSafeAdapterEndpoint('https://user:pass@erp.example.test/api', { lookupFn: publicLookup }))
      .rejects.toThrow(/credentials/);
    await expect(assertSafeAdapterEndpoint('http://127.0.0.1:4010/api', { nodeEnv: 'development' }))
      .resolves.toBeInstanceOf(URL);
  });

  test('webhook signatures verify only for the exact body within tolerance', () => {
    const body = Buffer.from('{"eventId":"evt-1"}');
    const header = signAdapterWebhook({ secret: 'hook-secret', rawBody: body, timestamp: 1_800_000_000 });
    expect(verifyAdapterWebhook({ secret: 'hook-secret', rawBody: body, header, now: 1_800_000_010 })).toBe(true);
    expect(verifyAdapterWebhook({ secret: 'hook-secret', rawBody: Buffer.from('{"eventId":"evt-2"}'), header, now: 1_800_000_010 })).toBe(false);
    expect(verifyAdapterWebhook({ secret: 'wrong', rawBody: body, header, now: 1_800_000_010 })).toBe(false);
    expect(verifyAdapterWebhook({ secret: 'hook-secret', rawBody: body, header, now: 1_800_001_000 })).toBe(false);
  });
});

describe('durable adapter jobs with fake provider contracts', () => {
  test('dedupes enqueue and isolates identical external ids per workspace', async () => {
    const db = new FakeDb();
    const first = await enqueueAdapterJob(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-1', payload: jsonPayload('ext-1'),
    });
    const dupe = await enqueueAdapterJob(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-1', payload: jsonPayload('ext-1'),
    });
    const otherTenant = await enqueueAdapterJob(db as never, {
      orgId: 'org_b', providerId: 'erp', objectType: 'product', externalId: 'ext-1', payload: jsonPayload('ext-1'),
    });
    expect(dupe.deduped).toBe(true);
    expect(dupe.job._id).toBe(first.job._id);
    expect(otherTenant.deduped).toBe(false);

    await upsertMapping(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-1', localId: 'local-a',
    });
    await upsertMapping(db as never, {
      orgId: 'org_b', providerId: 'erp', objectType: 'product', externalId: 'ext-1', localId: 'local-b',
    });
    expect((await resolveMapping(db as never, { orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-1' }))?.localId).toBe('local-a');
    expect((await resolveMapping(db as never, { orgId: 'org_b', providerId: 'erp', objectType: 'product', externalId: 'ext-1' }))?.localId).toBe('local-b');
  });

  test('missing provider configuration is never success and leaves jobs queued', async () => {
    const db = new FakeDb();
    await enqueueAdapterJob(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-1', payload: jsonPayload('ext-1'),
    });
    await expect(processNextAdapterJob(db as never, { orgId: 'org_a', provider: null }))
      .rejects.toThrow(AdapterConfigurationError);
    const summary = await reconcileAdapterJobs(db as never, 'org_a');
    expect(summary.countsByStatus.queued).toBe(1);
  });

  test('timeout-after-success retries with the same key and no duplicate external effect', async () => {
    const db = new FakeDb();
    const provider = new FakeAdapterProvider('erp', 'timeout-after-success');
    await enqueueAdapterJob(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-1', payload: jsonPayload('ext-1'),
    });
    expect(await processNextAdapterJob(db as never, { orgId: 'org_a', provider })).toBe('failed');
    expect(provider.externalEffectCount).toBe(1);
    expect(await processNextAdapterJob(db as never, { orgId: 'org_a', provider, now: new Date(Date.now() + 60_000) })).toBe('processed');
    expect(provider.externalEffectCount).toBe(1);
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    expect(new Set(provider.calls.map((call) => call.idempotencyKey)).size).toBe(1);
  });

  test('rate limits schedule a retry instead of completing', async () => {
    const db = new FakeDb();
    const provider = new FakeAdapterProvider('erp', 'rate-limit-once');
    const now = new Date('2026-11-25T00:00:00.000Z');
    await enqueueAdapterJob(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-1', payload: jsonPayload('ext-1'), now,
    });
    expect(await processNextAdapterJob(db as never, { orgId: 'org_a', provider, now })).toBe('failed');
    const queued = (db.collection('adapter_sync_jobs') as unknown as FakeCollection).docs[0];
    expect(new Date(queued.availableAt).getTime()).toBeGreaterThan(now.getTime() + 10_000);
    expect(await processNextAdapterJob(db as never, {
      orgId: 'org_a', provider, now: new Date(now.getTime() + 60_000),
    })).toBe('processed');
  });

  test('partial batches checkpoint completed items and retry only the remainder', async () => {
    const db = new FakeDb();
    const provider = new FakeAdapterProvider('erp', 'partial-batch-once');
    await enqueueAdapterJob(db as never, {
      orgId: 'org_a',
      providerId: 'erp',
      objectType: 'product',
      externalId: 'batch-1',
      payload: { items: [{ externalId: 'a' }, { externalId: 'b' }, { externalId: 'c' }, { externalId: 'd' }] },
    });
    const first = await processNextAdapterJob(db as never, { orgId: 'org_a', provider });
    expect(first).toBe('failed');
    const jobDoc = (db.collection('adapter_sync_jobs') as unknown as FakeCollection).docs[0];
    expect(jobDoc.status).toBe('queued');
    expect(jobDoc.payload.items.map((item: Doc) => item.externalId)).toEqual(['c', 'd']);
    expect(jobDoc.checkpoint.completedExternalIds).toEqual(['a', 'b']);

    expect(await processNextAdapterJob(db as never, { orgId: 'org_a', provider })).toBe('processed');
    expect(jobDoc.status).toBe('completed');
  });

  test('exhausted jobs dead-letter and can be requeued by an operator', async () => {
    const db = new FakeDb();
    const failing = { name: 'always-fail', push: async () => { throw new Error('provider exploded'); } };
    await enqueueAdapterJob(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-1',
      payload: jsonPayload('ext-1'), maxAttempts: 2,
    });
    expect(await processNextAdapterJob(db as never, { orgId: 'org_a', provider: failing as never })).toBe('failed');
    expect(await processNextAdapterJob(db as never, {
      orgId: 'org_a', provider: failing as never, now: new Date(Date.now() + 60_000),
    })).toBe('dead');
    const summary = await reconcileAdapterJobs(db as never, 'org_a');
    expect(summary.countsByStatus.dead).toBe(1);
    expect(summary.deadJobs[0]).toMatchObject({ externalId: 'ext-1', errorClass: 'Error' });

    const jobDoc = (db.collection('adapter_sync_jobs') as unknown as FakeCollection).docs[0];
    expect(await requeueAdapterJob(db as never, { orgId: 'org_a', jobId: String(jobDoc._id) })).toBe(true);
    const provider = new FakeAdapterProvider('erp');
    const drained = await drainAdapterJobs(db as never, { orgId: 'org_a', provider, providerId: 'erp' });
    expect(drained.processed).toBe(1);
  });
});

describe('adapter webhooks and canonical importers', () => {
  test('duplicate and out-of-order webhooks are applied exactly once in sequence order', async () => {
    const db = new FakeDb();
    const applied: number[] = [];
    const apply = async (event: { sequence?: number }) => { applied.push(event.sequence ?? -1); };
    const event = (eventId: string, sequence: number) => ({
      eventId, sequence, objectType: 'stock', externalId: 'ext-sku-1', data: { quantity: sequence },
    });

    expect(await processAdapterWebhook({ db: db as never, orgId: 'org_a', providerId: 'erp', event: event('evt-2', 2), apply }))
      .toMatchObject({ status: 'applied', sequence: 2 });
    expect(await processAdapterWebhook({ db: db as never, orgId: 'org_a', providerId: 'erp', event: event('evt-2', 2), apply }))
      .toMatchObject({ status: 'duplicate' });
    expect(await processAdapterWebhook({ db: db as never, orgId: 'org_a', providerId: 'erp', event: event('evt-1', 1), apply }))
      .toMatchObject({ status: 'stale' });
    expect(applied).toEqual([2]);
  });

  test('failed webhook handlers leave the receipt retryable', async () => {
    const db = new FakeDb();
    let attempts = 0;
    const apply = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('canonical command unavailable');
    };
    const event = { eventId: 'evt-fail', sequence: 1, objectType: 'stock', externalId: 'ext-sku-1', data: {} };
    await expect(processAdapterWebhook({ db: db as never, orgId: 'org_a', providerId: 'erp', event, apply }))
      .rejects.toThrow('canonical command unavailable');
    expect(await processAdapterWebhook({ db: db as never, orgId: 'org_a', providerId: 'erp', event, apply }))
      .toMatchObject({ status: 'applied' });
    expect(attempts).toBe(2);
  });

  test('stock importer applies only the canonical-command delta', async () => {
    const db = new FakeDb();
    await upsertMapping(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-sku-1', localId: '507f1f77bcf86cd799439011',
    });
    const commands: any[] = [];
    const handlers = {
      getOnHandQuantity: async () => 40,
      executeStockCommand: async (command: any) => { commands.push(command); },
      createShipment: async () => undefined,
      requestReturn: async () => undefined,
    };
    const dto = parseAdapterDto('stock', {
      schemaVersion: 1, externalId: 'ext-sku-1', quantity: 25, unit: 'each', recordedAt: '2026-11-25T00:00:00Z',
    }, { providerId: 'erp', workspaceId: 'org_a' });
    const result = await applyStockDto(db as never, handlers as never, { orgId: 'org_a', providerId: 'erp', dto: dto as never, sequence: 3 });
    expect(result).toEqual({ applied: true, delta: -15 });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ orgId: 'org_a', kind: 'adjustment', units: -15, productId: '507f1f77bcf86cd799439011' });
    expect(commands[0].eventKey).toMatch(/^adapter-stock:/);
  });

  test('shipment importer resolves mappings and calls the canonical command', async () => {
    const db = new FakeDb();
    await upsertMapping(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'order', externalId: 'ext-order-1', localId: '507f1f77bcf86cd799439021',
    });
    await upsertMapping(db as never, {
      orgId: 'org_a', providerId: 'erp', objectType: 'product', externalId: 'ext-sku-1', localId: '507f1f77bcf86cd799439011',
    });
    const calls: any[] = [];
    const handlers = {
      getOnHandQuantity: async () => 0,
      executeStockCommand: async () => undefined,
      createShipment: async (actor: any, orderId: string, input: any) => { calls.push({ actor, orderId, input }); },
      requestReturn: async () => undefined,
    };
    const dto = parseAdapterDto('shipment', {
      schemaVersion: 1,
      externalId: 'ext-ship-1',
      orderExternalId: 'ext-order-1',
      carrier: 'Shiprocket',
      trackingNumber: 'TRK-1',
      status: 'shipped',
      shippedAt: '2026-11-25T00:00:00Z',
    }, { providerId: 'erp', workspaceId: 'org_a' });
    await applyShipmentDto(db as never, handlers as never, {
      orgId: 'org_a',
      providerId: 'erp',
      dto: dto as never,
      lines: [{ productExternalId: 'ext-sku-1', quantity: 2 }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].orderId).toBe('507f1f77bcf86cd799439021');
    expect(calls[0].input.lines).toEqual([{ productId: '507f1f77bcf86cd799439011', quantity: 2 }]);
    expect(calls[0].actor).toMatchObject({ orgId: 'org_a', userId: 'adapter:erp' });
  });

  test('rate-limit error carries its retry delay', () => {
    expect(new ProviderRateLimitError('limited', 1234).retryAfterMs).toBe(1234);
  });
});
