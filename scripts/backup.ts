import { createHash } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MongoClient } from 'mongodb';
import {
  createBackupSnapshot,
  encryptBackupPayload,
  parseBackupKey,
  type BackupDbLike,
} from '../lib/backup/backup';
import { pruneBackupDirectory } from '../lib/backup/retention';

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length).trim() || undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function compactTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\..*$/, 'Z');
}

async function writeAtomic(path: string, data: Buffer | string): Promise<void> {
  const temp = `${path}.tmp-${process.pid}`;
  try {
    await writeFile(temp, data, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function main(): Promise<void> {
  const outDir = arg('out-dir') ?? process.env.BACKUP_DIR?.trim() ?? 'backups';
  await mkdir(outDir, { recursive: true });

  if (hasFlag('prune-only')) {
    const plan = await pruneBackupDirectory(outDir, { dryRun: !hasFlag('apply-prune') });
    console.log(JSON.stringify({
      mode: 'prune',
      dryRun: !hasFlag('apply-prune'),
      keep: plan.keep.map((entry) => entry.name),
      delete: plan.delete.map((entry) => entry.name),
    }));
    return;
  }

  const mongoUri = process.env.MONGO_URI?.trim();
  if (!mongoUri) throw new Error('MONGO_URI is required');
  const key = parseBackupKey(process.env.BACKUP_ENCRYPTION_KEY);
  const maxMb = Number(arg('max-mb') ?? '512');
  const maxBytes = Number.isFinite(maxMb) && maxMb > 0 ? Math.floor(maxMb * 1024 * 1024) : 512 * 1024 * 1024;
  const collectionsArg = arg('collections');
  const collections = collectionsArg ? collectionsArg.split(',').map((value) => value.trim()).filter(Boolean) : undefined;

  const client = new MongoClient(mongoUri);
  try {
    await client.connect();
    const sourceDb = client.db(arg('source-db') ?? process.env.BACKUP_SOURCE_DB?.trim() ?? undefined);
    const db = {
      collection: (name: string) => sourceDb.collection(name),
      databaseName: sourceDb.databaseName,
    } as unknown as BackupDbLike;

    let snapshot;
    if (hasFlag('allow-sequential')) {
      snapshot = await createBackupSnapshot(db, { collections, maxBytes });
    } else {
      const session = client.startSession();
      try {
        snapshot = await session.withTransaction(
          () => createBackupSnapshot(db, { collections, session, transactional: true, maxBytes }),
          { readConcern: { level: 'snapshot' } },
        );
      } finally {
        await session.endSession().catch(() => undefined);
      }
    }

    const artifact = encryptBackupPayload(snapshot.payload, { key, backupId: snapshot.manifest.backupId });
    const filename = `flowpilot-${compactTimestamp(new Date(snapshot.manifest.createdAt))}-${snapshot.manifest.backupId}.fpbackup`;
    const artifactPath = join(outDir, filename);
    const manifestPath = `${artifactPath}.manifest.json`;
    await writeAtomic(artifactPath, artifact);
    await writeAtomic(manifestPath, `${JSON.stringify({
      ...snapshot.manifest,
      artifact: filename,
      encryptedBytes: artifact.length,
      encryptedSha256: createHash('sha256').update(artifact).digest('hex'),
    }, null, 2)}\n`);

    if (hasFlag('prune')) {
      await pruneBackupDirectory(outDir);
    }

    console.log(JSON.stringify({
      backupId: snapshot.manifest.backupId,
      artifact: artifactPath,
      manifest: manifestPath,
      totalDocuments: snapshot.manifest.totalDocuments,
      collections: snapshot.manifest.collections.length,
      consistent: snapshot.manifest.snapshot.consistent,
      method: snapshot.manifest.snapshot.method,
      warnings: snapshot.manifest.snapshot.warnings,
    }));
  } finally {
    await client.close().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    event: 'backup.failed',
    errorClass: error instanceof Error ? error.name : 'UnknownError',
  }));
  process.exitCode = 1;
});
