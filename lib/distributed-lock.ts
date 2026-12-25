import { dbConnect } from './mongodb';

export interface LockResult {
  acquired: boolean;
}

interface LockDocument {
  _id: string;
  owner: string;
  expiresAt: Date;
  createdAt: Date;
}

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

export async function acquireLock(key: string, ttlMs: number, owner: string): Promise<boolean> {
  try {
    const conn = await dbConnect();
    const col = conn.connection.db!.collection<LockDocument>('distributed_locks');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    // Try atomic steal of expired or insert if missing via findOneAndUpdate with upsert and filter on expiry
    // First, try to insert if not exists
    try {
      await col.insertOne({ _id: key, owner, expiresAt, createdAt: now });
      return true;
    } catch (e: unknown) {
      if (errorCode(e) !== 11000) throw e;
      // Duplicate — check if expired, then try to steal
      const existing = await col.findOne({ _id: key });
      if (!existing) return false;
      const exp = existing.expiresAt ? new Date(existing.expiresAt) : null;
      if (exp && exp < now) {
        const updated = await col.findOneAndUpdate(
          { _id: key, expiresAt: { $lt: now } },
          { $set: { owner, expiresAt: new Date(Date.now() + ttlMs), createdAt: now } },
          { returnDocument: 'after' },
        );
        return !!updated;
      }
      return false;
    }
  } catch (e: unknown) {
    // Never grant a lock when the database cannot confirm ownership.
    console.warn('acquireLock failed:', e instanceof Error ? e.message : 'UnknownError');
    return false;
  }
}

export async function releaseLock(key: string, owner?: string): Promise<void> {
  try {
    const conn = await dbConnect();
    const col = conn.connection.db!.collection<LockDocument>('distributed_locks');
    if (owner) {
      await col.deleteOne({ _id: key, owner });
    } else {
      await col.deleteOne({ _id: key });
    }
  } catch (e: unknown) {
    console.warn('releaseLock failed:', e instanceof Error ? e.message : 'UnknownError');
  }
}

export async function refreshLock(key: string, ttlMs: number, owner: string): Promise<boolean> {
  try {
    const conn = await dbConnect();
    const col = conn.connection.db!.collection<LockDocument>('distributed_locks');
    const res = await col.updateOne({ _id: key, owner }, { $set: { expiresAt: new Date(Date.now() + ttlMs) } });
    return res.modifiedCount > 0;
  } catch {
    return false;
  }
}
