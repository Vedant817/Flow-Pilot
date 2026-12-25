# Deployment-owned indexes and indexed search

Owner: platform. Last reviewed: 2026-12-25.

## Separation of duties

Index DDL is deployment-owned. The production runtime connects with
least-privilege credentials (read/write on application collections, no
`createIndex` privilege) and never creates indexes at startup:

- `lib/mongodb.ts` only calls `ensureQueryIndexes` when
  `FLOWPILOT_APPLY_INDEXES=1` (local development opt-in). Otherwise it logs
  `mongo.indexes.skipped` once and continues; readiness then reports the
  index state explicitly instead of failing obscurely at query time.
- Knowledge bootstrap no longer provisions the text/vector indexes at
  runtime (`provisionRetrievalIndexes` in `lib/ai/memory.ts` is for the
  deploy step only).
- `npm run indexes:apply` (`scripts/apply-indexes.ts`) runs in the
  deployment pipeline with `MONGO_ADMIN_URI`: it creates all query indexes,
  provisions `hybrid_text` + `vec_idx_v3`, backfills normalized search keys
  (`backfillSearchKeys`, batched and idempotent), and verifies the critical
  index set. It exits non-zero if any critical index is still missing.

## Readiness

`GET /api/health/ready` reports `checks.indexes` from two read-only
verifications: `verifyQueryIndexes` (critical cursor/search indexes in
`lib/db-indexes.ts`) and `verifyRetrievalIndexes` (Atlas vector + text).
Missing indexes degrade readiness explicitly; they are never silently
created by a probe.

## Indexed tenant search

Orders, inventory, and dealer-network list endpoints search by prefix over
normalized key fields stored on each document (maintained by model
pre-validate hooks and the deployment backfill):

| Surface | Query fields | Index shape |
| --- | --- | --- |
| Orders | `nameKey`, `emailNormalized`, `phoneKey` (digits) | `{orgId, <key>, date:-1, time:-1, _id:-1}` |
| Inventory | `nameKey`, `categoryKey`, `warehouseKey` | `{orgId, <key>, name:1, _id:1}` |
| Dealers (demo) | `nameKey`, `dealerCodeKey`, `customerIdKey` | `{sourceId, <key>}` |

Search is prefix-based (`$gte`/`$lt` ranges via `lib/search/prefix.ts`), not
substring regex: matching is against the start of the normalized field.
Existing documents gain keys from the deployment backfill; new writes
maintain them in model hooks. Demo dealer documents gain keys on re-import
(`npm run data:import:uci`).

## Verification boundary

`__tests__/search-index-deployment.test.ts` covers prefix-range shapes,
model key maintenance, critical-index verification, the startup gate, and
backfill idempotency; route tests assert the orders/inventory/dealers
filters contain prefix ranges and no `$regex`. Live `explain()` plan
verification against a production-sized cluster remains a staging check.
