# Eight-week delivery tracker

This is an evidence tracker, not a claim that the roadmap is finished.
"Implemented" means code and automated checks exist. Real-service verification
remains separate and is listed at the end of each phase. No production
deployment or database mutation is authorized by this document.

## Phase 0 — Safety boundaries

Implemented:

- Active Clerk organization required for interactive workspace access; a default
  organization is reserved for explicitly authenticated maintenance.
- Organization predicates on order/inventory CRUD and promotion analytics.
- Central capability matrix enforced at every API route, server action, job,
  and AI tool (route authorization audit gate), with bounded request validation.
- Authenticated order creation requires an intent-bound idempotency key and
  atomic order/coupon/audit/event writes. No non-transactional fallback.
- Catalog pricing rejects unknown/ambiguous products and corrupt prices instead
  of manufacturing revenue.
- Database-index readiness is verified read-only at runtime; index DDL is
  deployment-owned (`scripts/apply-indexes.ts`, `docs/index-deployment.md`).
- Recursive Gmail MIME/attachment body extraction, retryable body-fetch failures,
  fail-closed ingestion lock, and checkpointed history-expiry recovery.
- Versioned resumable migration framework with staged, lease-fenced workspace
  moves, rollback, and SKU/search-key backfills.
- Administrator-only Google OAuth with expiring browser/user/workspace-bound,
  single-use state and workspace-bound encrypted refresh credentials.
- Explicit Clerk workspace selection/creation and a console onboarding gate.

Still required (live only):

- Adversarial integration tests against a real MongoDB replica set.
- Large-tenant resumable migration rehearsal and live Google certification.

## Phase 1 — Operational source of truth

Implemented:

- Order line product IDs and minor-unit price snapshots for new API orders.
- Controlled forward status transitions, cancellation reasons, stale-write
  detection, and transactional append-only order-event records.
- Durable order-created/canceled outbox with leased workers, separated
  per-consumer outcomes, bounded retries, and transactional rollup receipts.
- Automatic allocation with shortage/backorder recording and partial
  cancellation; audited stock movements and derived quantity-aware fulfillment.
- Manual shipments plus durable carrier label jobs, signed tracking webhooks,
  validated dropoff/parcel data, consent-checked notifications, and tracking-link
  rotation.
- Two-person authorized partial returns, quarantine release/scrap/rework under
  inspection authority, restocking-fee/tax credits capped at discounted booked
  value, and credit-memo settlement states.
- Resumable leased coupon issuance with checkpoints and consistent counters.
- Role-scoped exception queues (owner/age/severity/source/next-action/history).

Still required (live only):

- Scheduler provisioning verification against real cron infrastructure.
- Live carrier/settlement provider sandbox certification.

## Phase 2 — Trustworthy intelligence

Implemented:

- Organization-scoped analytics/retrieval foundations and deterministic memory
  chunk IDs.
- Snapshot-only booked-value money rules across product/customer/promotion/RFM
  analytics with explicit coverage (no invented fallbacks).
- Materialized daily rollup read models (with booked value, freshness, and
  reconciliation completeness) serving product analytics, deadstock, and
  price-adjustment reports without in-process order scans.
- Forecasts with cohorts, pooled backtests, drift alerts, canonical coverage,
  and sparse-history honesty.
- AI erasure tombstones with transactional chunk deletion; versioned
  golden/adversarial evals as a release gate; per-tenant inference admission,
  bounded embedding lanes, structured traces, and a readiness-gated long-lived
  inference worker. Retrieval is genuinely hybrid (authorized vector + indexed
  lexical fused via RRF).

Still required (live only):

- Cold/warm latency and resource-ceiling certification of the model plane on
  the deployment runtime.
- Live Atlas `vec_idx_v3`/text-index verification on a real cluster.

## Phase 3 — Production operations and integrations

Implemented:

- Cursor pagination with stable compound cursors and indexed prefix search
  throughout the application; deployment-owned index DDL separated from
  runtime credentials.
- Structured observability: correlation ids, spans (auth, Mongo, outbox,
  carrier, retrieval, model), allowlisted redacted logs, split liveness/
  readiness probes, and SLO definitions with owners/runbooks.
- Encrypted logical backups with isolated restore drills, GFS retention
  (RPO 24h / RTO 4h targets), and a gated production recovery runbook.
- Reproducible load/fault certification (synthetic + HTTP modes, budgets)
  and real-browser public-surface checks; authenticated flows covered by
  component suites.
- ERP/WMS/accounting adapter framework: versioned DTOs, encrypted
  per-workspace credentials with scopes and rotation, SSRF-safe endpoints,
  signed/deduped webhooks, and durable idempotent sync jobs calling canonical
  commands.
- Dependency remediation: 35 audit findings → 4 high, all dev-only in the
  Jest/jsdom chain (documented in `docs/dependency-triage.md`); Next.js
  16.5.3, Transformers 4.x. Repository-wide lint is clean and is a required
  CI gate (no advisory exception).
- Responsive mobile navigation, keyboard focus containment/restoration, and
  an accessible command palette.

Still required (live only):

- Explain-plan / million-record certification and signed-in staging
  load/browser passes against a disposable cluster with provider credentials.
- Live sandbox checks for Shopify, Stripe, Gmail, carrier, and ERP/WMS
  accounting providers.

## Verification boundaries

The repository can be typechecked, unit/component tested, and production-built
with a synthetic Clerk publishable key. This does not validate sign-in, real
MongoDB transactions/indexes, Gmail, Atlas retrieval, model packaging under the
deployment resource ceiling, or scheduler behavior.

Latest local gate (final landing): `npm run verify` green — typecheck clean,
91 jest suites / 554 tests passing, real ONNX classifier 8/8, production build
passing — plus `npm run lint` clean (0 problems) and `npm audit` at 4 high
(dev-only jsdom chain). The build used a synthetic publishable Clerk key, not
live service credentials.

CI speed pass (2026-12-26, inspired by reuse/incremental-check designs in
other toolchains; Blood itself was evaluated and rejected for this stack —
pre-alpha, no JS interop, experimental Windows target, production use
discouraged by its own README):

- `verify` no longer forces `jest --runInBand`; it uses `--maxWorkers=50%`.
  Local full suite: 94 suites / 569 tests passed at 4 workers (17s jest time
  warm); `npm run verify` exit 0 in 83s warm locally.
- CI caches `.next/cache` (next/jest transforms + build cache, 90.46 MiB
  saved) and `tsconfig.tsbuildinfo`, keyed on lockfile/config hashes with
  prefix restore-keys. Measured job durations: 75s no-cache baseline
  (`199d0fa`, serial), 113s first populating run (`faa6cdb`), 55s on the
  first cache-hit run (`1c60826`) — ~27% below baseline steady-state.
- ExcelJS `sharedStrings: 'emit'` evaluated for the UCI importer and
  rejected: parse-only bench 8.9s vs 8.5–9.3s for current `'cache'`, and
  `'emit'` corrupts string cells (2,947 vs 4,070 distinct SKUs). Parse is
  ~9s of the ~49s import; the rest is bulk writes, so no native parser.

Live disposable-cluster pass (2026-12-26, local Docker MongoDB 7 replica set,
seeded with 120,000 orders / 2,000 inventory / legacy-org fixtures):

- `indexes:apply` exits 0: runtime skipped DDL (`mongo.indexes.skipped`),
  admin script applied all indexes, critical set verified 14/14, `hybrid_text`
  present; vector index correctly absent on vanilla MongoDB.
- Explain checks are IXSCAN with bounded keys examined (orders prefix feed:
  1,144 keys / 25 returned over 120k orders; inventory prefix: 111 keys;
  org feed: 25 keys).
- Encrypted backup: 122,004 documents / 51 collections in one consistent
  transaction snapshot. Restore drill to an isolated database: `ok:true`,
  0 exceptions, ~13s; wrong-key restore refused (exit 1). The drill caught
  and this slice fixed a real bug (index keys captured as `$numberInt`
  wrappers).
- Workspace migration rehearsal: dry-run, then atomic apply moved 3 legacy
  records; source verified empty, target populated.
- Outbox drain processed the seeded order end-to-end (rollup, signals, and
  memory consumers done; rollup row written).
- `GET /api/health/ready` against the replica set: database `ok`, indexes
  degraded only on the Atlas vector index vanilla MongoDB cannot provide.

Realistic public-dataset pass (2026-12-26, same disposable replica set):

- UCI Online Retail (official UCI archive 352, CC BY 4.0) imported via
  `scripts/import-uci-retail.ts --reset`: 541,909 lines read, 25,901 invoices,
  4,381 dealers, 4,070 products across `demo_uci_*`; import ledger
  `completed`. `indexes:apply` re-verified critical set 14/14 present.
- Dealer-network data layer verified by replicating the exact route queries
  (`/api/network/overview`, `/api/network/dealers`) against this data:
  summary 4,381 dealers (3,662 active / 719 credit hold), revenue
  10,666,684.54, return rate 8.4%, 1,737 high/critical risk; UK dominates
  (3,951 dealers, revenue 9,025,222.08 of 38 countries). Keyset page 2 has no
  overlap with page 1; prefix search `uci-123` matches 43 dealers (and
  correctly 0 for nonexistent customer 12345). All hot paths explain as
  IXSCAN with docsExamined == limit (26) — revenue/riskScore/outstanding/
  lastOrder sorts, risk queue, OR prefix search over `*Key` indexes, 90-day
  trend, recent returns, top products. No COLLSCANs.
- Live public-daily import (`scripts/import-daily-public.ts --reset
  --limit=25`) against the real internet APIs: Open Food Facts 24 products
  written (1 skipped by cleaning rules), USAspending 25 awards, 21 merged
  signal docs (live Open-Meteo + Frankfurter USD/INR 92.89); one transient
  Nager.Date holiday fetch failure was handled as no-holidays. Ledger
  `completed`. These `demo_public_*` collections have no app reader yet —
  dataset infrastructure only.
- Encrypted backup over the realistic data: 576,644 documents / 12
  collections, one consistent transaction snapshot; isolated restore drill
  `ok:true` (exit 0), 0 exceptions, ~31s, counts match source per collection
  (incl. the completed `outbox_events` doc the drill asserts on); isolated
  target dropped afterwards.
- App readiness (`getReadiness`) against this database: database `ok`,
  `appIndexesPresent:true`, `textIndexPresent:true`, jobs `ok`; degraded
  only on `vectorIndexPresent:false` (Atlas-only, expected on vanilla
  MongoDB).
- Jest network suites (metrics + dealer pagination): 2 suites / 7 tests
  passed.

Production deployment (2026-12-26): Vercel project fixed (cron moved to
GitHub Actions; Root Directory corrected to repo root), production
deployment Ready, `GET /api/health/ready` on the production alias returns
`ready` with all index checks `ok` (deployment-owned indexes applied to
prod `store_db`), and the GitHub `cron-sync` workflow passed a manual
dispatch end-to-end (Shopify + carrier sweeps).

Still not evidenced (needs staging credentials/cluster): Atlas vector search
on a real Atlas cluster, provider sandboxes (Shopify/Stripe/Gmail/carrier/
ERP), HTTP-level dealer-network checks and signed-in staging browser/load
passes (both require a Clerk test org/session — dealer routes were verified
at the data layer only, UNVERIFIED at the HTTP layer).

Live end-user certification requires a disposable replica-set database and
working test Clerk organizations/users. Never claim browser/live-service checks
when only source review or mocks were used.

## Integration status

All slices land on `main` as separate timestamped commits (see `git log`) and
are pushed to `origin/main`. The detailed remaining implementation and
acceptance requirements live in the root [`todo.md`](../todo.md): every P0/P1
backlog item has a landed slice, and each unchecked box now remains only for
its live-verification remainder, which is recorded in that item's slice note.
