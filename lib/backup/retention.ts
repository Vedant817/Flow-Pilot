import { readdir, lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKUP_COLLECTIONS, EPHEMERAL_COLLECTIONS } from './backup';

export const BACKUP_POLICY = {
  /** Logical backups run daily; the recovery point objective is therefore 24h. */
  rpoHours: 24,
  /** Restore drills and production recovery target completion within 4 hours. */
  rtoHours: 4,
  dailyDays: 14,
  weeklyWeeks: 8,
  monthlyMonths: 6,
} as const;

export type RetentionClass =
  | 'tenant-operational'
  | 'audit-financial'
  | 'derived-rebuildable'
  | 'credential-encrypted'
  | 'ephemeral-not-backed-up'
  | 'public-import-not-backed-up';

const AUDIT_FINANCIAL = new Set([
  'financial_credits', 'promotion_audits', 'outbox_admin_audit', 'org_billing',
  'partial_cancellations', 'webhook_receipts',
]);
const DERIVED = new Set([
  'semantic_memory', 'daily_sales_rollup', 'projection_receipts', 'customer_signals',
  'scoreboard_recompute_requests',
]);
const CREDENTIAL = new Set(['integration_credentials', 'shop_connections']);

export function retentionClassForCollection(name: string): RetentionClass {
  if (name.startsWith('demo_') || name.startsWith('reference_')) return 'public-import-not-backed-up';
  if ((EPHEMERAL_COLLECTIONS as readonly string[]).includes(name)) return 'ephemeral-not-backed-up';
  if (AUDIT_FINANCIAL.has(name)) return 'audit-financial';
  if (DERIVED.has(name)) return 'derived-rebuildable';
  if (CREDENTIAL.has(name)) return 'credential-encrypted';
  return 'tenant-operational';
}

export const COLLECTION_RETENTION_POLICY: ReadonlyArray<{
  collection: string;
  retentionClass: RetentionClass;
  backedUp: boolean;
}> = Array.from(new Set([
  ...BACKUP_COLLECTIONS,
  ...EPHEMERAL_COLLECTIONS,
  'demo_uci_dealers', 'reference_products',
])).sort().map((collection) => ({
  collection,
  retentionClass: retentionClassForCollection(collection),
  backedUp: BACKUP_COLLECTIONS.includes(collection),
}));

export interface BackupArtifactRef {
  name: string;
  createdAt: Date;
}

export interface RetentionPlan {
  keep: Array<BackupArtifactRef & { reason: string }>;
  delete: Array<BackupArtifactRef & { reason: string }>;
}

const DAY_MS = 86_400_000;

function isoWeekKey(date: Date): string {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((target.getTime() - start.getTime()) / DAY_MS + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Grandfather-father-son retention for backup artifacts:
 * every artifact for 14 days, the newest per ISO week for 8 weeks, then the
 * newest per month for 6 months.
 */
export function planRetention(artifacts: BackupArtifactRef[], now: Date): RetentionPlan {
  const sorted = [...artifacts].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const keep: RetentionPlan['keep'] = [];
  const remove: RetentionPlan['delete'] = [];
  const kept = new Set<string>();
  const addKeep = (artifact: BackupArtifactRef, reason: string) => {
    if (kept.has(artifact.name)) return;
    kept.add(artifact.name);
    keep.push({ ...artifact, reason });
  };

  const dailyCutoff = now.getTime() - BACKUP_POLICY.dailyDays * DAY_MS;
  for (const artifact of sorted) {
    if (artifact.createdAt.getTime() >= dailyCutoff) addKeep(artifact, 'daily');
  }

  const weeklyCutoff = now.getTime() - BACKUP_POLICY.weeklyWeeks * 7 * DAY_MS;
  const weeksSeen = new Set<string>();
  for (const artifact of sorted) {
    if (artifact.createdAt.getTime() >= dailyCutoff || artifact.createdAt.getTime() < weeklyCutoff) continue;
    const week = isoWeekKey(artifact.createdAt);
    if (!weeksSeen.has(week)) {
      weeksSeen.add(week);
      addKeep(artifact, 'weekly');
    }
  }

  const monthlyCutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - BACKUP_POLICY.monthlyMonths + 1, 1));
  const monthsSeen = new Set<string>();
  for (const artifact of sorted) {
    if (artifact.createdAt.getTime() < monthlyCutoff.getTime()) continue;
    const month = monthKey(artifact.createdAt);
    if (!monthsSeen.has(month)) {
      monthsSeen.add(month);
      addKeep(artifact, 'monthly');
    }
  }

  for (const artifact of sorted) {
    if (!kept.has(artifact.name)) remove.push({ ...artifact, reason: 'expired' });
  }
  return { keep, delete: remove };
}

const ARTIFACT_PATTERN = /^flowpilot-(\d{8}T\d{6}Z)-[0-9a-f-]+\.fpbackup$/;

export function artifactTimestamp(name: string): Date | null {
  const match = ARTIFACT_PATTERN.exec(name);
  if (!match) return null;
  const compact = match[1];
  const iso = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}T${compact.slice(9, 11)}:${compact.slice(11, 13)}:${compact.slice(13, 15)}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Deletes only regular files matching this tool's artifact naming in `dir`. */
export async function pruneBackupDirectory(
  dir: string,
  opts: { now?: Date; dryRun?: boolean } = {},
): Promise<RetentionPlan> {
  const entries = await readdir(dir).catch(() => []);
  const artifacts: BackupArtifactRef[] = [];
  for (const name of entries) {
    const createdAt = artifactTimestamp(name);
    if (!createdAt) continue;
    const stat = await lstat(join(dir, name)).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
    artifacts.push({ name, createdAt });
  }
  const plan = planRetention(artifacts, opts.now ?? new Date());
  if (!opts.dryRun) {
    for (const artifact of plan.delete) {
      await unlink(join(dir, artifact.name)).catch(() => undefined);
    }
  }
  return plan;
}
