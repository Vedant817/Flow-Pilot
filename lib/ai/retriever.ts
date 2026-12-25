import { dbConnect } from '@/lib/mongodb';
import { embedText, cosineSimilarity, EMBEDDING_DIM } from './embeddings';
import { bootstrapKnowledge, type MemoryDoc, type MemoryKind } from './memory';
import { withSpan } from '@/lib/observability/telemetry';

export interface RetrievedDoc extends Pick<MemoryDoc, '_id' | 'kind' | 'title' | 'text'> {
  score: number;
  sourceVersion?: string;
  sourceUri?: string;
  generatedAt?: string;
}

const VECTOR_INDEX_NAME = 'vec_idx_v3';
export const TEXT_INDEX_NAME = 'hybrid_text';
/** Hard bound for the regex-window lexical scan; truncation is reported, never silent. */
export const LEXICAL_SCAN_CAP = 2000;

export interface RetrievalMeta {
  vectorUsable: boolean;
  lexicalSource: 'text-index' | 'regex-window' | 'none';
  lexicalCandidates: number;
  lexicalTruncated: boolean;
}

export function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2)
    .slice(0, 8);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type LexicalCandidate = Pick<MemoryDoc, '_id' | 'kind' | 'title' | 'text' | 'sourceVersion' | 'sourceUri' | 'createdAt'> & {
  embedding?: number[];
};

/** Pure lexical+cosine rescoring for the regex-window path. */
export function scoreLexicalCandidates(
  candidates: LexicalCandidate[],
  tokens: string[],
  queryVec: number[],
  limit: number,
): RetrievedDoc[] {
  if (!tokens.length) return [];
  return candidates
    .map((d) => {
      const haystack = `${d.title} ${d.text}`.toLowerCase();
      const overlap = tokens.reduce((acc, t) => acc + (haystack.includes(t) ? 1 : 0), 0) / tokens.length;
      const emb = Array.isArray(d.embedding) && d.embedding.length === EMBEDDING_DIM
        ? cosineSimilarity(queryVec, d.embedding)
        : 0;
      const score = 0.45 * overlap + 0.55 * emb;
      return {
        _id: String(d._id), kind: d.kind, title: d.title, text: d.text, score,
        sourceVersion: d.sourceVersion, sourceUri: d.sourceUri,
        generatedAt: d.createdAt?.toISOString(),
        _allTokens: tokens.every((t) => haystack.includes(t)),
      };
    })
    .filter((d) => d.score > 0.15 || d._allTokens)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit * 2)
    .map((doc) => {
      const { _allTokens: _omitted, ...rest } = doc;
      void _omitted;
      return rest;
    });
}

/**
 * Genuinely hybrid retrieval: the authorized vector tier and the indexed
 * lexical tier always both run (when available) and fuse via reciprocal
 * rank fusion, so exact lexical matches survive even when vector search is
 * unavailable, and semantic matches survive lexical misses. Authorization
 * (workspace/global, kind allowlist) and expiry filters apply in both tiers.
 */
export async function hybridRetrieveWithMeta(
  query: string,
  opts: { orgId: string; limit?: number; kinds?: MemoryKind[] },
): Promise<{ docs: RetrievedDoc[]; meta: RetrievalMeta }> {
  return withSpan('ai.retrieval', { orgId: opts.orgId, limit: opts.limit ?? 6 }, () =>
    hybridRetrieveInternal(query, opts));
}

async function hybridRetrieveInternal(
  query: string,
  opts: { orgId: string; limit?: number; kinds?: MemoryKind[] },
): Promise<{ docs: RetrievedDoc[]; meta: RetrievalMeta }> {
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 6)));
  const orgId = opts.orgId;
  if (!orgId) throw new Error('Workspace is required for retrieval');
  await bootstrapKnowledge();

  const conn = await dbConnect();
  const col = conn.connection.db!.collection<MemoryDoc>('semantic_memory');
  const queryVec = await embedText(query);
  const allowedWorkspaces = process.env.AI_PRIVATE_MEMORY_ENABLED === 'true' ? [opts.orgId, 'global'] : ['global'];
  const lifetime = { $or: [{ orgId: 'global' }, { expiresAt: { $gt: new Date() } }] };
  const baseFilter: Record<string, unknown> = {
    orgId: { $in: allowedWorkspaces },
    ...lifetime,
    ...(opts.kinds ? { kind: { $in: opts.kinds } } : {}),
  };
  const meta: RetrievalMeta = {
    vectorUsable: false,
    lexicalSource: 'none',
    lexicalCandidates: 0,
    lexicalTruncated: false,
  };

  // --- Vector tier (Atlas when provisioned; empty otherwise) ---
  let tier1: RetrievedDoc[] = [];
  try {
    const pipeline: Record<string, unknown>[] = [
      {
        $vectorSearch: {
          index: VECTOR_INDEX_NAME,
          path: 'embedding',
          queryVector: queryVec,
          numCandidates: Math.max(limit * 12, 120),
          limit: limit * 2,
          filter: baseFilter,
        },
      },
      { $project: { kind: 1, title: 1, text: 1, orgId: 1, expiresAt: 1, sourceVersion: 1, sourceUri: 1, createdAt: 1, score: { $meta: 'vectorSearchScore' } } },
    ];
    interface VectorRow {
      _id: unknown;
      kind: MemoryKind;
      title: string;
      text: string;
      orgId?: unknown;
      score?: unknown;
      expiresAt?: Date;
      sourceVersion?: string;
      sourceUri?: string;
      createdAt?: Date;
    }
    const raw = (await col.aggregate(pipeline, { maxTimeMS: 3000 }).toArray()) as unknown as VectorRow[];
    tier1 = raw
      .filter((d) => {
        return typeof d.orgId === 'string' && allowedWorkspaces.includes(d.orgId) &&
          (!opts.kinds || opts.kinds.includes(d.kind)) &&
          (d.orgId === 'global' || d.expiresAt instanceof Date && d.expiresAt > new Date());
      })
      .map((d) => ({
        _id: String(d._id),
        kind: d.kind,
        title: d.title,
        text: d.text,
        score: typeof d.score === 'number' ? d.score : 0,
        sourceVersion: d.sourceVersion, sourceUri: d.sourceUri, generatedAt: d.createdAt?.toISOString(),
      }));
    meta.vectorUsable = tier1.length > 0;
  } catch (error) {
    console.error('Vector retrieval unavailable', error instanceof Error ? error.name : 'UnknownError');
    meta.vectorUsable = false;
  }

  // --- Lexical tier (always runs when the query has tokens) ---
  let tier2: RetrievedDoc[] = [];
  const tokens = tokenizeQuery(query);
  if (tokens.length > 0) {
    try {
      const raw = await col.aggregate([
        { $match: { ...baseFilter, $text: { $search: tokens.join(' ') } } },
        { $addFields: { score: { $meta: 'textScore' } } },
        { $sort: { score: -1 } },
        { $limit: limit * 4 },
        { $project: { kind: 1, title: 1, text: 1, orgId: 1, expiresAt: 1, sourceVersion: 1, sourceUri: 1, createdAt: 1, score: 1 } },
      ], { maxTimeMS: 3000 }).toArray();
      meta.lexicalSource = 'text-index';
      meta.lexicalCandidates = raw.length;
      tier2 = raw
        .filter((d) => typeof d.orgId === 'string' && allowedWorkspaces.includes(d.orgId) &&
          (!opts.kinds || opts.kinds.includes(d.kind)) &&
          (d.orgId === 'global' || d.expiresAt instanceof Date && d.expiresAt > new Date()))
        .map((d) => ({
          _id: String(d._id), kind: d.kind, title: d.title, text: d.text,
          score: typeof d.score === 'number' ? d.score : 0,
          sourceVersion: d.sourceVersion, sourceUri: d.sourceUri,
          generatedAt: d.createdAt instanceof Date ? d.createdAt.toISOString() : undefined,
        }));
      if (tier2.length === 0) meta.lexicalSource = 'none';
    } catch {
      // No text index (or $text unsupported): regex-window path below. The
      // window is token-matched across all ages — not the newest 500 — with
      // an explicit cap reported in meta when truncation occurs.
      meta.lexicalSource = 'regex-window';
      const orClauses = tokens.flatMap((t) => [
        { title: { $regex: escapeRegex(t), $options: 'i' } },
        { text: { $regex: escapeRegex(t), $options: 'i' } },
      ]);
      const candidates = await col.find(
        { $and: [baseFilter, { $or: orClauses }] },
        {
          limit: LEXICAL_SCAN_CAP + 1,
          sort: { _id: 1 },
          projection: { kind: 1, title: 1, text: 1, embedding: 1, orgId: 1, expiresAt: 1, sourceVersion: 1, sourceUri: 1, createdAt: 1 },
        },
      ).toArray();
      meta.lexicalCandidates = candidates.length;
      meta.lexicalTruncated = candidates.length > LEXICAL_SCAN_CAP;
      tier2 = scoreLexicalCandidates(
        candidates.slice(0, LEXICAL_SCAN_CAP) as unknown as LexicalCandidate[],
        tokens,
        queryVec,
        limit,
      );
    }
  }

  return { docs: reciprocalRankFusion(tier1, tier2).slice(0, limit), meta };
}

export async function hybridRetrieve(
  query: string,
  opts: { orgId: string; limit?: number; kinds?: MemoryKind[] },
): Promise<RetrievedDoc[]> {
  return (await hybridRetrieveWithMeta(query, opts)).docs;
}

export function reciprocalRankFusion(...lists: RetrievedDoc[][]): RetrievedDoc[] {
  const K = 60;
  const scores = new Map<string, { doc: RetrievedDoc; score: number }>();
  for (const list of lists) {
    list.forEach((doc, rank) => {
      const key = doc._id;
      const contribution = 1 / (K + rank + 1);
      const existing = scores.get(key);
      if (existing) existing.score += contribution;
      else scores.set(key, { doc, score: contribution });
    });
  }
  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .map(({ doc, score }) => ({ ...doc, score }));
}
