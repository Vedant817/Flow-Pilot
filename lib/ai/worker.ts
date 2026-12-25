import { timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import type { ChatMessage } from './generator';

export interface AiWorkerDeps {
  warm: () => Promise<void>;
  generateOnce: (messages: ChatMessage[], opts: { orgId?: string }) => Promise<string>;
  embedBatch: (texts: string[]) => Promise<number[][]>;
  admissionStats: () => unknown;
  embeddingStats: () => unknown;
  secret?: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  return ['system', 'user', 'assistant'].includes(String(message.role)) &&
    typeof message.content === 'string' && message.content.length <= 4000;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    if (chunks.reduce((sum, c) => sum + c.length, 0) > 1_000_000) {
      throw Object.assign(new Error('Request body too large'), { status: 413 });
    }
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Body must be a JSON object'), { status: 400 });
  }
  return parsed as Record<string, unknown>;
}

function authorized(req: IncomingMessage, secret: string | undefined): boolean {
  if (!secret) return true;
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Bearer ')) return false;
  const expected = Buffer.from(secret);
  const provided = Buffer.from(header.slice('Bearer '.length));
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

/**
 * Long-lived inference worker handler. Readiness stays false until pinned
 * artifacts are warm; generation and embedding run through the same bounded
 * gates as the in-process paths, with per-tenant admission on generation.
 */
export function createAiWorkerHandler(deps: AiWorkerDeps) {
  let ready = false;
  let warming: Promise<void> | null = null;
  const ensureWarm = () => {
    warming ??= deps.warm()
      .then(() => { ready = true; })
      .catch(() => { warming = null; ready = false; });
    return warming;
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        void ensureWarm();
        sendJson(res, ready ? 200 : 503, {
          ready,
          admission: deps.admissionStats(),
          embeddingAdmission: deps.embeddingStats(),
        });
        return;
      }
      if (!authorized(req, deps.secret)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      await ensureWarm();
      if (!ready) {
        sendJson(res, 503, { error: 'Model artifacts are not ready' });
        return;
      }

      if (url.pathname === '/generate') {
        const body = await readJson(req);
        const messages = body.messages;
        if (!Array.isArray(messages) || messages.length === 0 || messages.length > 50 ||
          messages.some((m) => !isChatMessage(m))) {
          sendJson(res, 400, { error: 'messages must be 1-50 chat messages with content up to 4000 chars' });
          return;
        }
        const text = await deps.generateOnce(messages as ChatMessage[], {
          orgId: typeof body.orgId === 'string' ? body.orgId : undefined,
        });
        sendJson(res, 200, { text });
        return;
      }

      if (url.pathname === '/embed') {
        const body = await readJson(req);
        const texts = body.texts;
        if (!Array.isArray(texts) || texts.length === 0 || texts.length > 64 ||
          texts.some((t) => typeof t !== 'string' || t.length > 8000)) {
          sendJson(res, 400, { error: 'texts must be 1-64 strings up to 8000 chars' });
          return;
        }
        const embeddings = await deps.embedBatch(texts);
        sendJson(res, 200, { embeddings });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === 'number'
        ? (error as { status: number }).status
        : 500;
      const message = error instanceof Error ? error.message : 'AI worker failed';
      const capacity = /capacity exhausted/i.test(message);
      sendJson(res, capacity ? 429 : status === 500 ? 500 : status, {
        error: capacity ? 'Inference capacity exhausted' : status === 500 ? 'AI worker failed' : message,
      });
    }
  };
}
