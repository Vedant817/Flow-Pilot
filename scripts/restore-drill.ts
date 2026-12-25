import { readFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import {
  assertIsolatedTargetDatabase,
  decryptBackupPayload,
  parseBackupKey,
  parseBackupPayload,
  restoreBackupPayload,
  type BackupDbLike,
} from '../lib/backup/backup';
import { ensureQueryIndexes } from '../lib/db-indexes';
import { BACKUP_POLICY } from '../lib/backup/retention';

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length).trim() || undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const file = arg('file');
  const mongoUri = process.env.MONGO_URI?.trim();
  if (!file) throw new Error('--file=<backup artifact> is required');
  if (!mongoUri) throw new Error('MONGO_URI is required');
  const key = parseBackupKey(process.env.BACKUP_ENCRYPTION_KEY);
  const artifact = await readFile(file);
  const decrypted = decryptBackupPayload(artifact, { key });
  const parsed = parseBackupPayload(decrypted.payload);

  const client = new MongoClient(mongoUri);
  let targetDbName = arg('target-db');
  let targetValidated = false;
  let reportOk = false;
  try {
    await client.connect();
    const sourceDb = client.db(arg('source-db') ?? process.env.BACKUP_SOURCE_DB?.trim() ?? undefined);
    const sourceDatabaseName = sourceDb.databaseName;
    targetDbName ??= `${sourceDatabaseName}_restore_test_${parsed.manifest.backupId.slice(0, 8)}`;
    assertIsolatedTargetDatabase(targetDbName, {
      confirmIsolated: hasFlag('confirm-isolated-target'),
      sourceDatabase: sourceDatabaseName,
      productionRecovery: hasFlag('production-recovery'),
    });
    targetValidated = true;

    const targetDb = client.db(targetDbName);
    for (const entry of parsed.manifest.collections) {
      const count = await targetDb.collection(entry.name).countDocuments({});
      if (count > 0 && !hasFlag('production-recovery')) {
        throw new Error(`Target database ${targetDbName} is not empty (${entry.name}: ${count})`);
      }
    }

    const db = {
      collection: (name: string) => targetDb.collection(name),
      databaseName: targetDbName,
    } as unknown as BackupDbLike;
    let report = await restoreBackupPayload(db, parsed, { expectedBackupId: decrypted.backupId });
    try {
      await ensureQueryIndexes(targetDb);
    } catch {
      report = {
        ...report,
        ok: false,
        exceptions: [...report.exceptions, 'application index bootstrap failed after restore'],
      };
    }

    reportOk = report.ok;
    const keep = hasFlag('keep-target') || (!report.ok && hasFlag('keep-on-failure'));
    console.log(JSON.stringify({
      ...report,
      targetDatabase: targetDbName,
      sourceDatabase: sourceDatabaseName,
      durationMs: Date.now() - startedAt,
      rpoHours: BACKUP_POLICY.rpoHours,
      rtoHours: BACKUP_POLICY.rtoHours,
      targetKept: keep,
    }));
    if (!report.ok) process.exitCode = 1;
  } finally {
    const keep = hasFlag('keep-target') || (!reportOk && hasFlag('keep-on-failure'));
    const shouldDrop = targetValidated && targetDbName && !keep && !hasFlag('production-recovery');
    if (shouldDrop) {
      await client.db(targetDbName).dropDatabase().catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    event: 'restore_drill.failed',
    errorClass: error instanceof Error ? error.name : 'UnknownError',
  }));
  process.exitCode = 1;
});
