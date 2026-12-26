/**
 * Deployment-owned DDL: create/verify all query + search indexes and backfill
 * normalized search keys, using admin Mongo credentials. The runtime app
 * (`lib/mongodb.ts`) no longer creates indexes on startup, so production
 * credentials only need read/write on application collections.
 *
 *   MONGO_ADMIN_URI=... npm run indexes:apply
 *
 * MONGO_URI is used when MONGO_ADMIN_URI is unset (local development).
 */
import { MongoClient } from 'mongodb';
import mongoose from 'mongoose';
import { ensureQueryIndexes, verifyQueryIndexes } from '../lib/db-indexes';
import { backfillSearchKeys } from '../lib/migrations/framework';

async function main(): Promise<void> {
  const adminUri = process.env.MONGO_ADMIN_URI?.trim();
  const mongoUri = adminUri || process.env.MONGO_URI?.trim();
  if (!mongoUri) throw new Error('MONGO_ADMIN_URI (or MONGO_URI for local development) is required');
  if (!process.env.NEXT_RUNTIME && !adminUri) {
    console.warn('[apply-indexes] MONGO_ADMIN_URI is unset; falling back to MONGO_URI (local development only).');
  }

  // lib/mongodb captures MONGO_URI at module load; point it at the admin URI
  // before dynamically importing the retrieval helpers.
  process.env.MONGO_URI ??= mongoUri;
  const { provisionRetrievalIndexes, verifyRetrievalIndexes } = await import('../lib/ai/indexes');

  const client = new MongoClient(mongoUri);
  try {
    await client.connect();
    // The runtime hardcodes dbName 'store_db' (lib/mongodb.ts); default to the
    // same database here — connection URIs without a path database would
    // otherwise land indexes in the driver's default 'test' database.
    const db = client.db(process.env.BACKUP_SOURCE_DB?.trim() || 'store_db');
    await ensureQueryIndexes(db);
    await provisionRetrievalIndexes();
    const backfill = await backfillSearchKeys(db as never);
    const [appIndexes, retrievalIndexes] = await Promise.all([
      verifyQueryIndexes(db),
      verifyRetrievalIndexes(),
    ]);

    const report = {
      database: db.databaseName,
      appIndexes: { present: appIndexes.present, total: appIndexes.total, missing: appIndexes.missing },
      retrievalIndexes,
      backfill,
    };
    console.log(JSON.stringify(report, null, 2));
    if (!appIndexes.present) {
      console.error('[apply-indexes] Critical indexes are still missing after apply.');
      process.exitCode = 1;
    }
  } finally {
    await client.close().catch(() => undefined);
    // Retrieval helpers connect through Mongoose; close it so the script exits.
    await mongoose.disconnect().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    event: 'apply_indexes.failed',
    errorClass: error instanceof Error ? error.name : 'UnknownError',
  }));
  process.exitCode = 1;
});
