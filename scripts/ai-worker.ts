/**
 * Long-lived inference worker (non-Docker, node/tsx):
 *   npx tsx scripts/ai-worker.ts
 * Env: AI_WORKER_PORT (default 4310), AI_WORKER_SECRET (bearer, required for
 * non-loopback binds), AI_GEN_MODEL / AI_EMBED_MODEL with pinned revisions.
 * Readiness stays false until the pinned artifacts finish warming.
 */
import { createServer } from 'http';
import { generateOnce, getModelInfo, warmGenerator } from '../lib/ai/generator';
import { embedBatch, embeddingGateStats, warmEmbedder } from '../lib/ai/embeddings';
import { createAiWorkerHandler } from '../lib/ai/worker';
import { registerTelemetry, runWithTelemetryContext } from '../lib/observability/telemetry';

const port = Number(process.env.AI_WORKER_PORT || 4310);
const secret = process.env.AI_WORKER_SECRET?.trim() || undefined;

const handler = createAiWorkerHandler({
  secret,
  warm: async () => {
    await Promise.all([warmGenerator(), warmEmbedder()]);
  },
  generateOnce: (messages, opts) => generateOnce(messages, opts),
  embedBatch: (texts) => embedBatch(texts),
  admissionStats: () => getModelInfo().admission,
  embeddingStats: () => embeddingGateStats(),
});

registerTelemetry();
createServer((req, res) => runWithTelemetryContext(
  { headers: req.headers, source: 'ai-worker' },
  () => handler(req, res),
)).listen(port, () => {
  console.log(`AI worker listening on :${port} (auth ${secret ? 'required' : 'disabled — set AI_WORKER_SECRET'})`);
});
