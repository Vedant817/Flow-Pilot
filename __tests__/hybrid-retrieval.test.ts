/** @jest-environment node */
jest.unmock('mongodb');
jest.mock('../lib/mongodb', () => ({ dbConnect: jest.fn() }));
jest.mock('../lib/ai/embeddings', () => ({
  embedText: jest.fn(async () => [1, 0]),
  cosineSimilarity: (a: number[], b: number[]) => {
    const dot = a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);
    const na = Math.sqrt(a.reduce((s, v) => s + v * v, 0)) || 1;
    const nb = Math.sqrt(b.reduce((s, v) => s + v * v, 0)) || 1;
    return dot / (na * nb);
  },
  EMBEDDING_DIM: 2,
}));
jest.mock('../lib/ai/memory', () => ({ bootstrapKnowledge: jest.fn() }));

import { dbConnect } from '../lib/mongodb';
import {
  hybridRetrieveWithMeta,
  reciprocalRankFusion,
  tokenizeQuery,
} from '../lib/ai/retriever';

type Doc = Record<string, any>;

function matches(doc: Doc, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$and') return (expected as any[]).every((f) => matches(doc, f));
    if (key === '$or') return (expected as any[]).some((f) => matches(doc, f));
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      if ('$in' in expected) return (expected.$in as unknown[]).some((v) => String(v) === String(actual));
      if ('$gt' in expected) return actual > expected.$gt;
      if ('$regex' in expected) {
        return new RegExp(String(expected.$regex), expected.$options ?? '').test(String(actual ?? ''));
      }
      if ('$exists' in expected) return (actual !== undefined) === expected.$exists;
      return false;
    }
    return String(actual) === String(expected);
  });
}

function fakeCollection(docs: Doc[], opts: { vectorRows?: Doc[]; vectorThrows?: boolean; textThrows?: boolean } = {}) {
  return {
    aggregate: jest.fn((pipeline: Array<Record<string, any>>) => {
      const first = pipeline[0] ?? {};
      if ('$vectorSearch' in first) {
        if (opts.vectorThrows) throw new Error('no vector index on this cluster');
        const rows = (opts.vectorRows ?? []).filter((d) => matches(d, first.$vectorSearch.filter));
        return { toArray: async () => rows };
      }
      if ('$match' in first && '$text' in (first.$match ?? {})) {
        if (opts.textThrows) throw new Error('text index missing');
        const rows = docs.filter((d) => matches(d, first.$match));
        return { toArray: async () => rows };
      }
      throw new Error(`unexpected pipeline ${JSON.stringify(first)}`);
    }),
    find: jest.fn((filter: Record<string, any>, options?: any) => {
      let rows = docs.filter((d) => matches(d, filter));
      if (options?.sort?._id === 1) rows = [...rows].sort((a, b) => String(a._id).localeCompare(String(b._id)));
      if (options?.limit) rows = rows.slice(0, options.limit);
      return { toArray: async () => rows };
    }),
  };
}

function setup(docs: Doc[], opts?: Parameters<typeof fakeCollection>[1]) {
  const col = fakeCollection(docs, opts);
  (dbConnect as jest.Mock).mockResolvedValue({ connection: { db: { collection: () => col } } });
  return col;
}

const base = { orgId: 'org_a', kind: 'knowledge' as const };

const FUTURE = () => new Date(Date.now() + 86_400_000);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.AI_PRIVATE_MEMORY_ENABLED = 'true';
});

test('tokenizeQuery keeps meaningful tokens only', () => {
  expect(tokenizeQuery('What is the Basmati price, please?')).toEqual(['what', 'the', 'basmati', 'price', 'please'].filter((t) => t.length > 2));
  expect(tokenizeQuery('a an')).toEqual([]);
});

test('vector and lexical results fuse even when only one tier matches', async () => {
  const vectorDoc = { _id: 'vec-1', ...base, title: 'Semantic hit', text: 'unrelated words entirely', score: 0.9 };
  const lexicalDoc = { _id: 'lex-1', ...base, title: 'Basmati guide', text: 'basmati rice mandi prices', embedding: [0, 1], createdAt: new Date(), expiresAt: FUTURE() };
  setup([lexicalDoc, { ...vectorDoc, embedding: [0.2, 0.8] }], {
    vectorRows: [{ ...vectorDoc, expiresAt: new Date(Date.now() + 100000) }],
    textThrows: true,
  });

  const { docs, meta } = await hybridRetrieveWithMeta('basmati prices', { orgId: 'org_a', kinds: ['knowledge'] });
  const ids = docs.map((d) => d._id);
  expect(ids).toContain('vec-1');
  expect(ids).toContain('lex-1');
  expect(meta.vectorUsable).toBe(true);
});

test('old token-matching documents survive the lexical window (no newest-500 bias)', async () => {
  const old = {
    _id: 'old-1', ...base, title: 'Basmati archive',
    text: 'basmati rice historical prices', embedding: [1, 0], createdAt: new Date('2019-01-01'), expiresAt: FUTURE(),
  };
  const fillers = Array.from({ length: 600 }, (_, i) => ({
    _id: `new-${String(i).padStart(4, '0')}`, ...base,
    title: 'Basmati note', text: 'basmati short note', embedding: [0, 1],
    createdAt: new Date(Date.now() - i * 1000), expiresAt: FUTURE(),
  }));
  setup([old, ...fillers], { vectorThrows: true, textThrows: true });

  const { docs, meta } = await hybridRetrieveWithMeta('basmati', { orgId: 'org_a', kinds: ['knowledge'], limit: 6 });
  expect(meta.lexicalSource).toBe('regex-window');
  expect(docs.map((d) => d._id)).toContain('old-1');
  expect(docs[0]._id).toBe('old-1');
});

test('lexical truncation past the scan cap is reported, not silent', async () => {
  const many = Array.from({ length: 2005 }, (_, i) => ({
    _id: `doc-${String(i).padStart(4, '0')}`, ...base, title: 'Basmati', text: 'basmati', embedding: [1, 0], expiresAt: FUTURE(),
  }));
  setup(many, { vectorThrows: true, textThrows: true });
  const { meta } = await hybridRetrieveWithMeta('basmati', { orgId: 'org_a', kinds: ['knowledge'] });
  expect(meta.lexicalTruncated).toBe(true);
  expect(meta.lexicalCandidates).toBe(2001);
});

test('foreign and expired documents never enter either tier', async () => {
  const foreign = { _id: 'f1', orgId: 'org_b', kind: 'knowledge', title: 'Basmati', text: 'basmati', embedding: [1, 0] };
  const expired = {
    _id: 'e1', ...base, title: 'Basmati', text: 'basmati', embedding: [1, 0],
    expiresAt: new Date(Date.now() - 1000),
  };
  setup([foreign, expired], { vectorThrows: true, textThrows: true });
  const { docs } = await hybridRetrieveWithMeta('basmati', { orgId: 'org_a', kinds: ['knowledge'] });
  expect(docs).toEqual([]);
});

test('reciprocal rank fusion rewards documents ranked by both tiers', () => {
  const a = { _id: 'a', kind: 'knowledge' as const, title: 'A', text: 'x', score: 1 };
  const b = { _id: 'b', kind: 'knowledge' as const, title: 'B', text: 'x', score: 1 };
  const fused = reciprocalRankFusion([a, b], [b, a]);
  expect(fused.map((d) => d._id)).toEqual(['a', 'b']);
  expect(fused[0].score).toBeCloseTo(1 / 61 + 1 / 62, 10);
});
