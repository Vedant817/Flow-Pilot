# Backup, retention and restore runbook

Owner: platform. Last reviewed: 2026-12-25.

## Objectives

| Objective | Target | Mechanism |
| --- | --- | --- |
| RPO | 24 hours | Daily encrypted logical backup (`npm run backup:create`, scheduled by `.github/workflows/backup.yml` or an external scheduler with the same secrets). |
| RTO | 4 hours | Restore drill measures wall-clock restore + verification time; production recovery follows the gated steps below. |
| Retention | GFS: daily 14d, weekly 8w, monthly 6mo | `lib/backup/retention.ts` (`planRetention`/`pruneBackupDirectory`); apply with `npm run backup:create -- --prune` or `npm run backup:prune -- --apply-prune`. |

## What is backed up

`BACKUP_COLLECTIONS` in `lib/backup/backup.ts`: all tenant collections plus
operational/financial collections (orders, inventory and movements,
shipments/returns/credits, outbox and operation state, FlowPoint/Shopify
sync state, billing, integration credentials). Excluded by design:

- `demo_*` / `reference_*` public imports (reproducible from source scripts).
- `distributed_locks`, `oauth_states`, `rate_limit_buckets`, `data_imports`
  (short-lived runtime state that must not be replayed).

Snapshot consistency: the create script first tries a read-concern
`snapshot` transaction across the whole logical read. Clusters without
transactions require an explicit `--allow-sequential`, which records
`method: "sequential"` and any outbox drift in the manifest instead of
claiming consistency. Large deployments that exceed transaction limits
should prefer the platform snapshot/mongodump path and treat this tool as
the verified drill format.

## Artifact protection

- AES-256-GCM encryption with `BACKUP_ENCRYPTION_KEY` (32 bytes as
  base64/base64url or 64-char hex). The key lives only in the secret manager;
  it is never written into artifacts, manifests, logs, or the repo
  (`.env.example` documents the empty slot only).
- Artifacts are written atomically (temp file + rename, mode `0600`) under
  `BACKUP_DIR` (default `./backups`, gitignored). Each artifact header carries
  the backup id, creation time, key fingerprint (first 12 hex of
  `sha256(key)`), plaintext hash/size, IV, and GCM tag; the tag covers the
  header via AAD, so header tampering also fails decryption.
- A `.manifest.json` sidecar records collection counts/hashes, index specs,
  outbox status counts, and the encrypted artifact SHA-256 for inventory.
- **Key rotation:** generate a new key, re-encrypt outstanding artifacts
  during the rotation window (decrypt with the old key, encrypt with the
  new), and only then retire the old key. Artifacts encrypted under a retired
  key are unrecoverable — the fingerprint in the header tells you which key
  each artifact needs before you start.

## Restore drill (default, isolated)

```bash
npm run backup:restore-drill -- \
  --file=backups/flowpilot-<stamp>-<backup-id>.fpbackup \
  --target-db=store_db_restore_test_<short-id> \
  --confirm-isolated-target
```

The drill refuses a non-empty target, refuses the source database name,
requires the explicit isolated-target confirmation, decrypts and verifies
every collection hash/count before writing, recreates indexes (including
Atlas search indexes where the driver supports them), runs the application
index bootstrap, and reconciles counts, ownership, idempotency keys, and
outbox status counts. The disposable target database is dropped afterwards
unless `--keep-target` (or `--keep-on-failure` after a failed run) is given.
Exit code is non-zero unless verification is clean. Corrupt artifacts,
wrong keys, truncated payloads, and partial writes fail safely: decryption
or payload verification happens before any target write, and a failed drill
drops its partial target.

## Production recovery (gated)

Production restore is a deliberate, two-person operation:

1. Confirm the incident and declare recovery; pause writes/crons that would
   race the restore.
2. Set `ALLOW_PRODUCTION_RESTORE=1` in the operator environment only, pick
   the newest artifact whose sidecar matches (`encryptedSha256`), and verify
   the key fingerprint matches the intended key generation.
3. Run the drill command against an isolated target first and review the
   reconciliation report.
4. Only then run with `--production-recovery` against the production target.
   The tool never drops the production database for you.
5. Re-run index bootstrap, replay/reconcile outbox state (drain via the
   admin process endpoint after verification), and keep the pre-recovery
   database untouched until the recovered system passes health checks
   (`/api/health/ready`).
6. Unset `ALLOW_PRODUCTION_RESTORE` and record the incident timeline.

## Retention classes inside the database

`COLLECTION_RETENTION_POLICY` in `lib/backup/retention.ts` classifies every
collection. Short-lived state expires via existing TTL indexes
(conversations, semantic memory, distributed locks, OAuth states, rate-limit
buckets). Audit/financial collections (`financial_credits`,
`promotion_audits`, `outbox_admin_audit`, `org_billing`, webhook receipts)
are retained for the life of the workspace and are covered by backups;
credential collections are backed up encrypted-at-rest and must be restored
with the same integration encryption keys to remain usable. Deleting backup
artifacts follows the GFS plan above and never touches database documents.

## Failure modes exercised by tests

Wrong key, tampered ciphertext/header, truncated payload, collection hash
mismatch, duplicate `_id`, invalid ownership types, duplicate order
idempotency keys, missing recreated indexes, inconsistent outbox counts,
non-isolated targets, and expired-artifact pruning. See
`__tests__/backup-restore.test.ts`.
