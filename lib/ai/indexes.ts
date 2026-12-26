import { dbConnect } from '@/lib/mongodb';
import type { MemoryDoc } from './memory';

/**
 * Retrieval index verification/provisioning, deliberately free of the
 * transformers/embedding imports that `memory.ts` pulls in: readiness
 * probes import this module in serverless runtimes where the native
 * embedding stack may not load, and that must not poison index checks.
 */

interface IndexBoot {
  vectorIndexChecked?: boolean;
  knowledgeSeeded?: boolean;
}

function indexBoot(): IndexBoot {
  const holder = globalThis as { __flowpilotMemBoot?: IndexBoot };
  return holder.__flowpilotMemBoot ?? (holder.__flowpilotMemBoot = {});
}

async function getCollection() {
  const conn = await dbConnect();
  return conn.connection.db!.collection<MemoryDoc>('semantic_memory');
}

/** Verify provisioned retrieval indexes (Atlas vector + lexical text). */
export async function verifyRetrievalIndexes(): Promise<{
  vectorIndex: string;
  vectorIndexPresent: boolean;
  textIndex: string;
  textIndexPresent: boolean;
}> {
  const col = await getCollection();
  let vectorIndexPresent = false;
  try {
    const indexes = col.listSearchIndexes();
    for await (const idx of indexes) {
      if (idx.name === 'vec_idx_v3') vectorIndexPresent = true;
    }
  } catch {
    vectorIndexPresent = false;
  }
  let textIndexPresent = false;
  try {
    const names = await col.listIndexes().toArray();
    textIndexPresent = names.some((idx) => idx.name === 'hybrid_text');
  } catch {
    textIndexPresent = false;
  }
  return { vectorIndex: 'vec_idx_v3', vectorIndexPresent, textIndex: 'hybrid_text', textIndexPresent };
}

/**
 * Deployment-owned provisioning for retrieval indexes (text + Atlas vector).
 * The runtime no longer creates indexes; `scripts/apply-indexes.ts` calls
 * this with admin credentials. Silently no-ops on non-Atlas MongoDB.
 */
export async function provisionRetrievalIndexes(): Promise<void> {
  indexBoot().vectorIndexChecked = false;
  await ensureVectorIndex();
}

/** Attempts to provision an Atlas Vector Search index; silently no-ops on non-Atlas MongoDB. */
async function ensureVectorIndex(): Promise<void> {
  const boot = indexBoot();
  if (boot.vectorIndexChecked) return;
  boot.vectorIndexChecked = true;
  try {
    const col = await getCollection();
    await col.createIndex(
      { title: 'text', text: 'text' },
      { name: 'hybrid_text', default_language: 'none' },
    ).catch(() => undefined);
  } catch {
    // Lexical regex-window fallback handles retrieval without the text index.
  }
  try {
    const col = await getCollection();
    const indexes = col.listSearchIndexes();
    for await (const idx of indexes) {
      if (idx.name === 'vec_idx_v3') return;
    }
    await col.createSearchIndex({
      name: 'vec_idx_v3',
      type: 'vectorSearch',
      definition: {
        fields: [
          { type: 'vector', path: 'embedding', numDimensions: 384, similarity: 'cosine' },
          { type: 'filter', path: 'kind' },
          { type: 'filter', path: 'orgId' },
          { type: 'filter', path: 'expiresAt' },
        ],
      },
    });
  } catch {
    // Local MongoDB or older driver — lexical fallback handles retrieval.
  }
}
