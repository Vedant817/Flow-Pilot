import { pipeline, env } from '@huggingface/transformers';
import { MODEL_MANIFEST, pinnedRevision } from './model-manifest';
import { InferenceGate } from './runtime';
import { withSpan } from '@/lib/observability/telemetry';

export const EMBEDDING_DIM = 384;
const MODEL_ID = process.env.AI_EMBED_MODEL || 'Xenova/all-MiniLM-L6-v2';

if (process.env.NODE_ENV === 'production') {
  env.cacheDir = '/tmp/flowpilot-hf-cache';
}
// NOTE: do NOT set env.allowLocalModels = false here — it is process-global
// and would break lib/nlp/classify, which loads a committed local encoder.

interface EmbedderCache {
  promise: Promise<Embedder> | null;
}

interface EmbedOutput {
  data: Float32Array;
}

type Embedder = (
  input: string | string[],
  options: { pooling: 'mean'; normalize: false }
) => Promise<EmbedOutput>;

declare global {
  var __flowpilotEmbedder: EmbedderCache | undefined;
}

const cache: EmbedderCache =
  global.__flowpilotEmbedder ?? (global.__flowpilotEmbedder = { promise: null });

/** Bounded embedding concurrency: native calls run in small lanes. */
const embeddingGate = new InferenceGate(2, 16);

export function embeddingGateStats() {
  return embeddingGate.stats();
}

export async function warmEmbedder(): Promise<void> {
  await getEmbedder();
}

async function getEmbedder() {
  if (!cache.promise) {
    const revision = pinnedRevision(MODEL_ID, process.env.AI_EMBED_REVISION, MODEL_MANIFEST.embeddings);
    cache.promise = withSpan('model.embedding.load', { model: MODEL_ID }, () =>
      pipeline('feature-extraction', MODEL_ID, { dtype: 'q8', revision }) as unknown as Promise<Embedder>)
      .catch((error: unknown) => {
        // A failed initialization must not poison the process-wide cache.
        cache.promise = null;
        throw error;
      });
  }
  return cache.promise;
}

function normalize(vec: Float32Array | number[]): number[] {
  const arr = Array.from(vec);
  let norm = 0;
  for (const v of arr) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return arr.map((v) => v / norm);
}

export async function embedText(text: string): Promise<number[]> {
  const embedder = await getEmbedder();
  const release = await embeddingGate.acquire();
  try {
    const output = await embedder(text, { pooling: 'mean', normalize: false });
    return normalize(output.data as Float32Array);
  } finally {
    release();
  }
}

export async function embedBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const embedder = await getEmbedder();
  const release = await embeddingGate.acquire();
  let output: EmbedOutput;
  try {
    output = await embedder(texts, { pooling: 'mean', normalize: false });
  } finally {
    release();
  }
  const dim = EMBEDDING_DIM;
  const result: number[][] = [];
  const flat = Array.from(output.data as Float32Array);
  for (let i = 0; i < texts.length; i++) {
    result.push(normalize(flat.slice(i * dim, (i + 1) * dim)));
  }
  return result;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}
