/** @jest-environment node */
import { createServer, request as httpRequest } from 'http';
import type { AddressInfo } from 'net';
import { InferenceGate } from '../lib/ai/runtime';
import { runAiEvals, AI_EVAL_VERSION } from '../lib/ai/evals';
import { createAiWorkerHandler } from '../lib/ai/worker';
import { emitAiTrace } from '../lib/ai/trace';

describe('golden/adversarial AI evaluations', () => {
  test('the versioned eval set passes in full', () => {
    const report = runAiEvals();
    expect(report.version).toBe(AI_EVAL_VERSION);
    expect(report.total).toBeGreaterThanOrEqual(25);
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(report.total);
  });
});

describe('per-tenant inference admission', () => {
  test('a tenant at its cap queues behind others fairly', async () => {
    const gate = new InferenceGate(1, 8, 1);
    const releaseA = await gate.acquire(undefined, 'org_a');
    const order: string[] = [];
    const pB = gate.acquire(undefined, 'org_b').then((rel) => { order.push('b'); return rel; });
    const pA2 = gate.acquire(undefined, 'org_a').then((rel) => { order.push('a2'); return rel; });
    await Promise.resolve();
    expect(gate.stats()).toMatchObject({ active: 1, queued: 2 });

    releaseA();
    const releaseB = await pB;
    expect(order).toEqual(['b']);
    releaseB();
    const releaseA2 = await pA2;
    expect(order).toEqual(['b', 'a2']);
    releaseA2();
    expect(gate.stats()).toMatchObject({ active: 0, queued: 0 });
  });

  test('per-tenant queue bounds reject overflow', async () => {
    const gate = new InferenceGate(1, 1, 1);
    const release = await gate.acquire(undefined, 'org_a');
    const waiting = gate.acquire(undefined, 'org_a');
    await expect(gate.acquire(undefined, 'org_a')).rejects.toThrow('capacity exhausted');
    release();
    const releaseWaiting = await waiting;
    releaseWaiting();
  });

  test('aborted waiters leave the queue', async () => {
    const gate = new InferenceGate(1, 8, 1);
    const release = await gate.acquire(undefined, 'org_a');
    const controller = new AbortController();
    const waiting = gate.acquire(controller.signal, 'org_b');
    controller.abort();
    await expect(waiting).rejects.toThrow('aborted');
    expect(gate.stats().queued).toBe(0);
    release();
  });
});

describe('structured traces', () => {
  test('emits only allowlisted fields to the webhook', async () => {
    const bodies: string[] = [];
    const fetchFn = (async (_url: string, init: any) => {
      bodies.push(String(init.body));
      return { ok: true, status: 200 };
    }) as never;
    const prevUrl = process.env.AI_TRACE_WEBHOOK_URL;
    const prevSecret = process.env.AI_TRACE_WEBHOOK_SECRET;
    process.env.AI_TRACE_WEBHOOK_URL = 'https://trace.example/ingest';
    process.env.AI_TRACE_WEBHOOK_SECRET = 'trace-secret';
    try {
      await emitAiTrace({
        orgId: 'org_a', intent: 'attention', toolIds: ['orders_overview'],
        toolPolicy: { orders_overview: 'allowed' }, sourceIds: ['s1'],
        generationMode: 'deterministic-facts', totalMs: 42,
      }, fetchFn);
    } finally {
      if (prevUrl === undefined) delete process.env.AI_TRACE_WEBHOOK_URL; else process.env.AI_TRACE_WEBHOOK_URL = prevUrl;
      if (prevSecret === undefined) delete process.env.AI_TRACE_WEBHOOK_SECRET; else process.env.AI_TRACE_WEBHOOK_SECRET = prevSecret;
    }
    const parsed = JSON.parse(bodies[0]);
    expect(parsed).toMatchObject({ orgId: 'org_a', intent: 'attention', totalMs: 42 });
    expect(Object.keys(parsed).sort()).not.toContain('query');
    expect(bodies[0]).not.toContain('secret');
  });
});

const callWorker = (base: string, path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  new Promise<{ status: number; json: any }>((resolve, reject) => {
    const url = new URL(path, base);
    const req = httpRequest({
      hostname: url.hostname, port: url.port, path: url.pathname + url.search,
      method: init?.method ?? 'GET', headers: init?.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.from(c as string)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 500, json: text ? JSON.parse(text) : {} });
      });
    });
    req.on('error', reject);
    if (init?.body) req.write(init.body);
    req.end();
  });

describe('AI worker handler', () => {
  async function withServer(deps: Parameters<typeof createAiWorkerHandler>[0], run: (base: string) => Promise<void>) {
    const server = createServer(createAiWorkerHandler(deps));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await run(`http://127.0.0.1:${port}`);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  const baseDeps = () => ({
    secret: 'worker-secret',
    warm: async () => undefined,
    generateOnce: async (messages: any[], opts: any) => `echo:${opts.orgId ?? ''}:${messages.length}`,
    embedBatch: async (texts: string[]) => texts.map(() => [0.1, 0.2]),
    admissionStats: () => ({ active: 0, queued: 0 }),
    embeddingStats: () => ({ active: 0, queued: 0 }),
  });

  test('health reports readiness only after warm completes', async () => {
    let resolveWarm!: () => void;
    const warmPromise = new Promise<void>((resolve) => { resolveWarm = resolve; });
    await withServer({ ...baseDeps(), warm: () => warmPromise }, async (base) => {
      const before = await callWorker(base, '/health');
      expect(before.status).toBe(503);
      resolveWarm();
      const after = await callWorker(base, '/health');
      expect(after.status).toBe(200);
      expect(after.json).toMatchObject({ ready: true });
    });
  });

  test('generate requires auth and validates messages', async () => {
    await withServer(baseDeps(), async (base) => {
      const unauthorized = await callWorker(base, '/generate', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(unauthorized.status).toBe(401);

      const authed = { authorization: 'Bearer worker-secret', 'content-type': 'application/json' };
      const bad = await callWorker(base, '/generate', { method: 'POST', headers: authed, body: JSON.stringify({ messages: [] }) });
      expect(bad.status).toBe(400);

      const good = await callWorker(base, '/generate', {
        method: 'POST', headers: authed,
        body: JSON.stringify({ orgId: 'org_a', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(good.status).toBe(200);
      expect(good.json).toEqual({ text: 'echo:org_a:1' });
    });
  });

  test('embed bounds input and capacity errors map to 429', async () => {
    await withServer(baseDeps(), async (base) => {
      const authed = { authorization: 'Bearer worker-secret', 'content-type': 'application/json' };
      const tooMany = await callWorker(base, '/embed', {
        method: 'POST', headers: authed,
        body: JSON.stringify({ texts: Array.from({ length: 65 }, () => 'x') }),
      });
      expect(tooMany.status).toBe(400);
    });

    await withServer({
      ...baseDeps(),
      generateOnce: async () => { throw new Error('Inference capacity exhausted'); },
    }, async (base) => {
      const authed = { authorization: 'Bearer worker-secret', 'content-type': 'application/json' };
      const response = await callWorker(base, '/generate', {
        method: 'POST', headers: authed,
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(response.status).toBe(429);
    });
  });
});
