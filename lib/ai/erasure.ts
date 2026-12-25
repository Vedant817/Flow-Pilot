import type { MemoryKind } from './memory';

export interface ErasureCollection {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  find(filter: Record<string, unknown>): {
    sort(spec: Record<string, number>): { limit(n: number): { toArray(): Promise<Array<Record<string, unknown>>> } };
    toArray(): Promise<Array<Record<string, unknown>>>;
  };
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  deleteMany(filter: Record<string, unknown>, options?: Record<string, unknown>): Promise<{ deletedCount: number }>;
  countDocuments(filter: Record<string, unknown>): Promise<number>;
}

export interface ErasureSession {
  withTransaction(fn: () => Promise<void>): Promise<void>;
  endSession(): Promise<void>;
}

export interface ErasureDb {
  collection(name: string): ErasureCollection;
  startSession?: () => Promise<ErasureSession>;
}

const CONTROLS = 'ai_source_controls';
const MEMORY = 'semantic_memory';

/**
 * Erase one source from memory: write the tombstone and delete its chunks
 * in a single transaction, so ingestion racing the erasure either commits
 * entirely before (and is then deleted) or sees the tombstone and stops.
 */
export async function eraseSource(
  db: ErasureDb,
  input: { orgId: string; kind: MemoryKind; refId: string; actorUserId: string; now?: Date },
): Promise<{ erased: boolean; chunksDeleted: number }> {
  const now = input.now ?? new Date();
  const scope = { orgId: input.orgId, kind: input.kind, refId: input.refId };
  let chunksDeleted = 0;

  const apply = async (session?: unknown) => {
    const controls = db.collection(CONTROLS);
    const existing = await controls.findOne(scope);
    await controls.updateOne(
      scope,
      {
        $set: { erasedAt: now, erasedBy: input.actorUserId, updatedAt: now },
        $inc: { version: 1 },
        $setOnInsert: { orgId: input.orgId, kind: input.kind, refId: input.refId, createdAt: now },
      },
      session ? { session, upsert: true } : { upsert: true },
    );
    void existing;
    const result = await db.collection(MEMORY).deleteMany(scope, session ? { session } : undefined);
    chunksDeleted = result.deletedCount ?? 0;
  };

  if (db.startSession) {
    const session = await db.startSession();
    try {
      await session.withTransaction(() => apply(session));
    } finally {
      await session.endSession().catch(() => undefined);
    }
  } else {
    await apply();
  }
  return { erased: true, chunksDeleted };
}

export async function isSourceErased(
  db: ErasureDb,
  orgId: string,
  kind: MemoryKind,
  refId: string,
): Promise<boolean> {
  const control = await db.collection(CONTROLS).findOne({ orgId, kind, refId });
  return Boolean(control?.erasedAt);
}

/**
 * Legacy private chunks written before retention existed have no expiry.
 * Expire them now so retrieval stops trusting them (they remain until the
 * TTL sweep deletes them, but are never served again).
 */
export async function expireLegacyPrivateMemory(
  db: ErasureDb,
  orgId: string,
  now = new Date(),
): Promise<{ expired: number }> {
  const col = db.collection(MEMORY) as unknown as {
    updateMany?: (
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
    ) => Promise<{ modifiedCount: number }>;
  };
  if (typeof col.updateMany !== 'function') return { expired: 0 };
  const many = await col.updateMany(
    { orgId, expiresAt: { $exists: false } } as never,
    { $set: { expiresAt: now } },
  );
  return { expired: many.modifiedCount ?? 0 };
}

export async function listSourceControls(
  db: ErasureDb,
  orgId: string,
  limit = 200,
): Promise<Array<Record<string, unknown>>> {
  return db.collection(CONTROLS)
    .find({ orgId })
    .sort({ updatedAt: -1 })
    .limit(limit)
    .toArray();
}

export async function inspectSource(
  db: ErasureDb,
  orgId: string,
  kind: MemoryKind,
  refId: string,
): Promise<{ erasedAt: Date | null; chunks: Array<Record<string, unknown>> }> {
  const control = await db.collection(CONTROLS).findOne({ orgId, kind, refId });
  if (control?.erasedAt) return { erasedAt: new Date(control.erasedAt as string | number | Date), chunks: [] };
  const docs = await db.collection(MEMORY)
    .find({ orgId, kind, refId })
    .sort({ _id: 1 })
    .limit(200)
    .toArray();
  return {
    erasedAt: null,
    chunks: docs.map((doc) => ({
      _id: String(doc._id),
      title: doc.title,
      snippet: String(doc.text ?? '').slice(0, 200),
      contentHash: doc.contentHash ?? null,
      sourceVersion: doc.sourceVersion ?? null,
      createdAt: doc.createdAt ?? null,
      expiresAt: doc.expiresAt ?? null,
    })),
  };
}
