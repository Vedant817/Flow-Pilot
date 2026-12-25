# Production implementation backlog

This is the authoritative **remaining-work** list after the current feature is
landed. An unchecked item is not implemented or not sufficiently verified.
Code passing unit tests/build/CI is not live-service or production certification.

## Current implementation — do not duplicate

- Active Clerk organization access, normalized role permissions, opaque public
  tracking, authenticated Gmail notifications and admin-only OAuth.
- Workspace-bound encrypted Gmail credentials and one-time OAuth state.
- Canonical order persistence shared by web, Gmail and reviewed drafts:
  catalog SKU/money snapshots, transactional audit events and durable outbox.
- Stock movement/reservation ledger, derived per-line fulfillment, atomic
  cancellation release and optimistic metadata updates.
- Manual carrier/tracking shipment records and delivery proof.
- Two-person return authorization, partial inspection receipts, damaged-stock
  quarantine and exact cumulative discounted credit **memos**. These are not
  external payment refunds.
- Snapshot-based overview/net booked-value reporting and explicit coverage.
- Chronological forecast selection/calibration/held-out evaluation, empirical
  horizon intervals, bounded catalog pages and honest unavailable metrics.
- AI tool policy, sensitive-text redaction, deterministic operational facts,
  guarded citations, bounded local generation, cancellation/deadlines, pinned
  model revisions and provenance. Private vector memory is opt-in with retention.
- Mobile workspace/navigation/command-palette accessibility and verified CI.

## Operating constraints

- Continue on `main`; do not create a branch/worktree unless explicitly requested.
- Do not use Docker. Use Node-based fixtures and approved test services.
- Secrets belong in private environment/secret-manager configuration, never Git,
  logs, test fixtures derived from real accounts, or this document.
- Do not mutate the existing remote database without identifying its target and
  obtaining approval. No production dataset is a test fixture.
- Every money/stock/integration feature needs negative, concurrency and
  retry/fault tests, not only a successful request.
- Live checks requiring keys are pending; mocked tests must be labeled as such.

## P0 — Release-blocking correctness and security

### 1. Legacy catalog/order reconciliation and deployment migration

- [ ] Add a versioned, resumable migration framework, not a sequence of
  untracked `updateMany` calls.
  - Reuse `lib/migrations/workspace.ts`; add migration records/checkpoints,
    source/target versions, dry-run plan, expected counts and verification.
  - Backfill canonical SKU IDs only for exact, unique **tenant-scoped** matches.
    Ambiguous, renamed or missing SKUs must become an operator exception.
  - Never recreate historical prices from today's inventory price or a ₹50
    fallback. Finance must confirm original invoice snapshots with a supporting
    reference and audit event where evidence is missing.
  - Preserve original placement instants and separate delivery dates; normalize
    business dates consistently to `Asia/Kolkata`.
  - Inventory legacy opening entries remain `legacy_snapshot`, not fabricated
    historical audit completeness.
  - Larger-than-10,000-record workspace moves need staged, resumable migration
    and cutover, collision/reference checks, and projection re-key/rebuild.
  - Encrypted integration credentials require re-encryption/reconnection; never
    merely change their `orgId`.
  - **Acceptance:** interruption/resume, duplicate target names/keys, missing
    foreign references, legacy keyed orders without hashes, and repeated dry
    runs are tested. A failed rehearsal cannot partially move a tenant.
  - **Slice landed:** `lib/migrations/framework.ts` — versioned run records with
    checkpoints, idempotent dry-run plans (hash-verified, zero tenant writes),
    staged resumable moves for >10k tenants with collision abort and stamped
    rollback, derived-collection rebuild, and tenant-scoped exact/unique SKU
    backfill that never recreates prices and records ambiguous/missing/invalid
    rows as exceptions. Verified by `__tests__/migration-framework.test.ts`.
    Remaining: live-replica-set rehearsal, finance price-confirmation workflow,
    and the cutover runbook.

### 2. Durable outbox completion, demand semantics and projection rebuild

- [ ] Provision and implement a long-running non-Docker worker/scheduler.
  - Extend `lib/orders/outbox.ts` with graceful shutdown, bounded batches,
    lease renewal/fencing, attempt limits and explicit exhausted-event recovery.
  - A worker must check whether its fenced completion update actually matched.
    A lost lease is not a successfully processed event.
  - Separate rollup, customer-signal and AI-memory outcomes so a model outage
    cannot silently stall essential financial/operational projections.
  - Add admin-only queue depth/age/error/history and audited retry UI/API.
  - Add immutable before/after event snapshots for amendments/cancellation,
    not projections based on an arbitrarily mutated current order.
  - Define forecasting demand as accepted ordered units, cancellations excluded;
    returns must not silently rewrite originally observed demand.
  - Coordinate `lib/analytics/rollup.ts` rebuilds with consumer receipts and
    in-flight events. Current `$merge` backfill must not retain stale target-only
    rows or double count an event already included in the rebuild.
  - **Acceptance:** crashes before/after each side effect, lease expiry, duplicate
    deliveries, retries after ambiguous commits, cancellation before projection,
    and rebuild during ingestion produce the same reconciled totals.
  - **Slice landed:** `lib/orders/outbox.ts` now renews its lease before each
    consumer, checks every fenced write's `modifiedCount` (a lost lease is
    reported `lease_lost`, never processed), and records per-consumer outcomes
    (rollup/signals/memory) on the event — an AI-memory outage completes the
    event degraded instead of stalling the rollup, and resumes skip finished
    consumers. `GET/POST /api/admin/outbox` + `/admin/outbox` page expose depth,
    age, failures and audited retry. `backfillRollups` now rebuilds under a
    per-workspace distributed lock (in-flight deltas fail retryable instead of
    being overwritten) and deletes stale target-only rows. Verified by
    `order-outbox` + `outbox-admin` suites. Remaining: long-running worker
    process/graceful shutdown, immutable amendment snapshots, and live
    crash-reconciliation drills.

### 3. Gmail history recovery, channel ownership and ingestion bounds

- [ ] Complete `app/api/webhook/gmail/route.ts` recovery for expired history.
  - Handle Gmail history 404 as a reconciliation requirement; do not retry the
    same unusable cursor forever or jump past unprocessed messages.
  - Use bounded, checkpointed resync with durable per-message deduplication,
    incident metadata and operator-visible progress.
  - Renew the ingestion lease while processing pages; stop advancing the cursor
    after loss of ownership.
  - Bound pages/messages/time and hand off remaining work to a durable job.
  - Bind incoming mailbox identity and topic/channel configuration to the
    connected workspace. Add multi-tenant channel setup instead of one global
    `GMAIL_ORG_ID` when that product scope is enabled.
  - Persist malformed/empty/MIME-unresolvable messages as explicit review cases;
    do not silently classify missing evidence as successful ingestion.
  - Provide credential disconnect/revocation and key-rotation/reconnection UX.
  - **Acceptance:** nested MIME, attachment failures, stale/expired/out-of-order
    history, partial page failures, concurrent notifications and forged mailbox
    identity cannot lose or duplicate an order.
  - **Slice landed:** `lib/gmail/recovery.ts` + webhook changes — history 404 is
    detected and becomes an incident (`gmail_incidents`) with a bounded,
    deduped resync over a recent window (synthesized through the same
    per-message pipeline); the ingestion lease renews per message and loss
    stops the run with 503 before the cursor advances; pages/messages/time are
    bounded (`truncated` keeps the checkpointed cursor for the next
    notification); the cursor checkpoints after each fully processed history
    item; empty-body mail persists an explicit error record instead of
    vanishing; `POST /api/gmail/disconnect` revokes a workspace credential.
    Verified by `gmail-recovery` + `gmail-webhook` + `gmail-disconnect` suites.
    Remaining: per-workspace Pub/Sub channel binding (still one global
    `GMAIL_ORG_ID`) and live Google certification.

### 4. Coupon issuance/reversal recovery and promotion consistency

- [ ] Replace synchronous issuance in `app/api/admin/schemes/issue/route.ts`
  with a resumable leased job.
  - Persist eligibility version, customer checkpoint and per-batch outcome.
  - Coupon issuance, counters and batch checkpoint must commit consistently.
    Existing coupons cannot cause lost counters after a retry.
  - Generate collision-resistant holdout codes; email prefixes are not unique.
  - Add job progress/history/resume/cancel and failed-job reconciliation UI.
  - Specify cancellation/return coupon policy: lifetime usage, benefit reversal,
    global/per-customer caps, expiration and reissue eligibility.
  - Record audit reversals without accidentally granting reusable discounts.
  - **Acceptance:** failures at each batch boundary and counter update, overlapping
    jobs, repeated customers and canceled/returned orders reconcile exactly.
  - **Slice landed:** `lib/promotions/issuance.ts` — leased, resumable issuance
    slices committing coupons + scheme counters + job checkpoint per batch
    (one transaction when sessions are available), eligibility version +
    customer checkpoint + per-batch outcomes persisted on `SchemeIssueJob`,
    exact counter deltas by recount (no proportional estimates), deterministic
    collision-resistant holdout codes, and cancel-at-batch-boundary. The issue
    route is now a 202 create/resume/cancel API; the Promotions page polls,
    resumes and cancels jobs. Verified by `__tests__/coupon-issuance.test.ts`.
    Remaining: explicit cancellation/return benefit-reversal policy recording
    and live overlapping-job drills.

### 5. Complete authorization and request/response schemas

- [ ] Audit every route, server action, job and AI tool against one capability
  matrix in `lib/authorization.ts`.
  - Separate contact-level/customer PII from aggregate dashboard access.
  - Enforce ownership and permissions inside reusable command boundaries as well
    as routes; no client-controlled user/org/role substitution.
  - Define permitted service actors for imports and integrations explicitly.
  - Validate JSON shape, types, safe money/quantity ranges, maximum sizes,
    allowed fields, IDs, enums and dates before database/network operations.
  - Finish CSRF/origin/content-type policy for all interactive mutations.
  - Bound all query execution and return sanitized error classes/messages.
  - Add role-aware controls backed by server capabilities, not merely hidden UI.
  - **Acceptance:** multi-tenant/wrong-role matrix includes every route/tool and
    denial happens before reads/writes; malformed inputs never become writes.
  - **Slice landed:** every `app/api/**/route.ts` now carries an in-handler guard
    (capability/workspace/permission/maintenance or signature verification),
    enforced by `__tests__/route-authorization-audit.test.ts` with the sole
    public allowlist being hashed-token tracking. The two previously open demo
    network routes now require `tenant.network.read`; orders, inventory,
    pricing, analytics, copilot, schemes and coupon validation migrated to
    `requireCapability`. New `lib/validation/request.ts` bounds JSON bodies
    (413 oversized, 400 non-object/malformed) and string/number fields, applied
    to orders, inventory, schemes, coupon validation and feedback. Verified by
    the audit + validation + capabilities suites. Remaining: exhaustive
    per-route wrong-role matrix execution, CSRF/origin policy for non-Clerk
    mutations, and remaining routes' body bounds.
  - **Slice landed 2026-11-16:** `lib/authorization.ts` now holds a declarative
    capability matrix and `assertCapabilityForRole`; `lib/auth.ts` exposes the
    single enforcement point `requireCapability`. All six admin/scheduled-job
    routes declare a capability. Verified by `__tests__/capabilities.test.ts`
    plus the full gate (253 tests, 8/8 classifier, build). The per-route and
    per-tool audit and the request-schema half of this item remain open.

## P1 — Complete operational workflows

### 6. Automatic allocation, shortages and partial cancellation

- [ ] Add atomic allocation commands for all canonical order lines.
  - Reserve no more than available stock or remaining ordered units.
  - Record shortages/backorders and deterministic allocation policy.
  - Implement cancellation of **unfulfilled remaining** line quantities on
    partially fulfilled orders without reversing shipped units.
  - Preserve original line snapshots; track canceled/fulfilled/returned quantities
    separately, with immutable before/after events.
  - Release reservations and reconcile promotional/financial effects in the same
    transaction. Never mutate order labels independently of the ledger.
  - **Acceptance:** competing orders for the final unit, allocation vs cancellation,
    partial cancellation vs dispatch, duplicate intent and stale versions.
  - **Slice landed:** `allocateOrder` reserves `min(available, remaining)` per
    canonical line in one transaction, records durable shortages/backorders
    (including unmapped lines) in `allocation_shortages`, and is idempotent per
    request key; `cancelUnfulfilled` releases reservations, records
    `canceledUnits` separately from fulfilled/returned, re-derives status from
    the remaining obligation (shipped units untouched), and warns when a coupon
    was applied (benefit reversal remains the returns/settlement workflow).
    Exposed as `order.allocate` / `order.cancel_unfulfilled` operations with
    shortage visibility on the operations page. Verified by
    `__tests__/order-allocation.test.ts`. Remaining: live competing-order
    contention drills on a replica set.

### 7. Carrier integration, delivery and customer notification

- [ ] Extend current manual shipment workflow in `lib/orders/operations.ts`.
  - Add validated private delivery addresses, parcel/weight/unit metadata,
    label creation, carrier references, tracking events and delivery exceptions.
  - External label/provider calls belong outside the Mongo transaction, using
    durable idempotent jobs and provider request keys.
  - Validate signed carrier webhooks and prevent out-of-order status regression.
  - Add order/customer notification jobs with consent, templates and retries;
    do not widen Gmail read scope merely to send messages.
  - Add audited tracking-link issuance/rotation for inbound/reviewed orders.
    Persist only token hashes; expose the bearer URL only to an authorized
    requester and never logs. Generating a hash without delivering the raw
    token does not create a usable customer tracking link.
  - Distinguish dispatched/fulfilled quantities from delivered shipment state.
  - **Acceptance:** provider timeout after successful label creation, duplicate
    webhook, failed delivery, partial shipments and retried notification.
  - **Slice landed:** validated private dropoff addresses + parcel metadata on
    dispatch; label creation as a durable leased job outside the dispatch
    transaction with provider idempotency keys (manual deterministic provider
    offline, HTTP adapter when configured); signed carrier webhooks with
    duplicate suppression and forward-only status transitions (delivered is
    terminal, out-of-order events are audit-recorded but never applied);
    consent-checked notification jobs (shipped/delivered templates, bounded
    retries, webhook sender only when configured — no Gmail scope widening);
    audited tracking-link rotation storing only token hashes. Carrier +
    notification drains run via `POST/GET /api/admin/carrier/process` and the
    six-hourly cron. Verified by `__tests__/carrier.test.ts`. Remaining: live
    carrier certification and partial-shipment label splits.

### 8. Return disposition, financial settlement and archival

- [ ] Finish lifecycle around current return authorization/credit memos.
  - Add quarantine release/scrap/rework commands with inspection authority and
    explicit audit provenance; quarantined goods cannot be reserved or sold.
  - Add restocking fees/tax handling where applicable, original-invoice currency
    policy and approved settlement/correction workflow.
  - Connect credit memos to an accounting/payment adapter. Record separate
    pending/confirmed/failed refund states; a local memo is not a payment refund.
  - Prevent credit total exceeding original discounted booked value.
  - Add safe SKU archival, not deletion of movement history; handle authorized
    returns into an archived SKU without hiding physical goods.
  - **Acceptance:** multiple partial receipts, damaged/resalable splits, cumulative
    rounding, multiple authorized returns, duplicate settlement and provider error.
  - **Slice landed:** quarantine disposition commands (`quarantine_release` /
    `quarantine_scrap` / `quarantine_rework`) under returns-approver inspection
    authority, with quarantined units excluded from available-to-reserve;
    restocking-fee (bps) and tax (bps) handling on return receipts producing
    gross/fee/tax/net credit memos capped cumulatively at the discounted booked
    value; settlement states (pending/confirmed/failed) via a manual adapter
    offline or an HTTP adapter when configured — a local memo is never
    presented as an external refund; safe SKU archival (fenced, refuses
    reserved/quarantined stock, preserves movement history, blocks new
    reservations/receipts while allowing quarantine disposition and damaged
    returns). Verified by `__tests__/return-settlement.test.ts`. Remaining:
    live accounting-provider certification.

### 9. Role-specific exceptions and onboarding

- [ ] Add actionable exception queues for warehouse, inventory, finance and admin.
  - Missing SKU/invoice evidence, shortages, pending approvals, late delivery,
    stalled jobs, unpriced analytics and integration conflicts.
  - Include owner, age, severity, source link, next action and resolution history.
  - Workspace selection is implemented; finish invitations/role assignment,
    permissions explanation, demo-vs-real-data separation and initial data setup.
  - Approval controls need reject/request-changes reasons and two-person policy.
  - **Acceptance:** each role sees only permitted data/actions; outages are not
    rendered as empty warehouses or successful zero metrics.
  - **Slice landed:** role-scoped exception queues (`lib/exceptions/queue.ts`)
    deriving shortages, pending approvals, late deliveries, missing-SKU
    evidence, unpriced SKUs, stalled issuance jobs, exhausted outbox events and
    integration errors into warehouse/inventory/finance/admin queues with
    owner, age, severity, source link, next action and resolution history;
    cleared sources auto-resolve only when their bounded scan completed;
    acknowledge/resolve/dismiss enforce queue ownership and a resolution note.
    Onboarding status derives every step from real workspace counts (errors
    surface, never fake zeros), the setup page explains demo-vs-real data and
    the capability matrix with Clerk workspace/member switching, and scheme
    rejection now requires a reason under the same two-person rule as approval.
    Verified by `exceptions` + `scheme-reject` suites. Remaining: live
    wrong-role browser matrix.

## P1 — Analytics and AI correctness

### 10. Monetary consistency across every report/tool

- [ ] Extend current snapshot-based overview to all remaining analytics.
  - Audit `app/api/customer-analytics`, `product-analytics`, price/deadstock
    reports, `lib/promotions/analytics.ts`, `signals.ts`, RFM and private AI tools.
  - Remove quantity-as-currency proxies and current-catalog-price historical joins.
  - Report currency and basis (booked value, credits, cash or recognized revenue)
    explicitly; do not add incompatible currencies.
  - Coverage must include missing/unverified legacy snapshots and invalid credits.
    Incomplete totals must remain labeled subtotals.
  - Distinguish lifetime new customers from single-order customers in a period.
  - **Acceptance:** repricing/renaming today's SKU cannot change a historical
    invoice; return credits affect the correct posting period; no ₹50 fallback.
  - **Slice landed:** shared snapshot-money rules in `lib/analytics/money.ts`
    (verified booked gross from `pricing.finalMinor`/`lineValueMinor` only,
    canceled excluded, unverified counted in coverage). Product analytics no
    longer joins today's catalog prices (₹50 fallback deleted); customer
    top-spenders no longer use quantity×100; promotion holdout revenue no
    longer estimates ₹50/line; RFM signals value only snapshot-priced orders
    (unverified orders contribute units and set `priceEstimated`); discount
    estimates no longer default to ₹500. Deadstock/price-adjustment responses
    are explicitly labeled current-catalog estimates, never booked revenue.
    Verified by `__tests__/money-consistency.test.ts`. Remaining: credit
    posting-period treatment in every rollup and lifetime-vs-period customer
    distinction in customer analytics.

### 11. Forecast, drift and replenishment certification

- [ ] Complete validation beyond the current chronological forecast implementation.
  - Reconcile unmapped legacy demand; expose canonical-only coverage per SKU.
  - Collect actual supplier lead times, purchasing/holding costs and stockout
    censoring evidence before claiming EOQ/cost-optimal purchasing.
  - Backtest by SKU cohort (intermittent, seasonal, new, declining) and horizon.
    Keep selection, calibration and final validation disjoint.
  - Measure empirical coverage, bias, WAPE/MAE and benchmark against naive models;
    zero-demand and sparse histories require unavailable—not invented—confidence.
  - Add drift alerts, model/version history and operator feedback.
  - **Acceptance:** reproducible held-out fixtures, no future information leakage,
    honest sparse-history outputs and documented interval limitations.
  - **Slice landed:** demand cohorts (new/intermittent/seasonal/declining/stable)
    classified from the series itself with pooled per-cohort held-out backtests
    (MAE/WAPE/coverage weighted by observed volume); drift detection comparing
    recent actuals to forecast expectation with a >50% alert threshold;
    explicit history quality (insufficient <14d, sparse <28d) with unavailable
    intervals and UNKNOWN urgency instead of invented confidence; forecasts now
    expose the calibration boundary proving selection/calibration/validation
    disjointness; per-SKU canonical demand coverage and org-level
    unmapped-order exclusion counts in the forecast report. Verified by
    `__tests__/forecast-certification.test.ts`. Remaining: real supplier
    lead-time/cost evidence before any EOQ claim (still explicitly null),
    model/version history and operator feedback.

### 12. AI privacy, provenance and erasure completion

- [ ] Finish lifecycle around current AI governance/retention controls.
  - Add authenticated personal conversation deletion and admin source-erasure
    APIs/UI. Use `ai_source_controls` tombstones to prevent later re-ingestion.
  - Serialize erasure against embedding/upsert transactions and invalidate stale
    deterministic chunks when a source shrinks or changes.
  - Migrate old private memory/conversations to explicit retention or erase them;
    private records without expiry are intentionally not trusted for retrieval.
  - Separate ingestion time, source event time, source version and answer time.
    Persist validated citation IDs, tool policy decision and model/prompt version.
  - Add source inspection with permission re-check and an erased/expired response.
  - Strengthen PII/credential detection with adversarial fixtures. Current
    redaction/citation checks are controls, not formal semantic groundedness proof.
  - **Acceptance:** erasure vs pending outbox/embedding race cannot recreate private
    data; forbidden/expired/foreign sources never enter model or response context.
  - **Slice landed:** `lib/ai/erasure.ts` — tombstone + chunk deletion in one
    transaction (ingestion checks the tombstone inside its own transaction, so
    races cannot resurrect erased data), stale tail-chunk invalidation when a
    source shrinks, bulk expiry for legacy private memory without retention,
    admin source-erasure/inspection APIs + `/admin/ai` UI (erased sources
    answer 410 with no chunks), authenticated conversation deletion (owner or
    workspace admin) with a UI action, and persisted per-answer provenance:
    answer time, validated citation source ids/versions, tool-policy
    allowed/denied snapshot, prompt version and model revision. Verified by
    `ai-erasure` + `conversation-delete` + `ai-governance` suites. Remaining:
    adversarial PII/groundedness fixtures beyond current controls.

### 13. AI evaluation and long-lived model execution

- [ ] Add the non-Docker long-lived inference service/worker and release-gating evals.
  - Warm pinned/checksummed artifacts; readiness is false on load failure.
  - Current admission is process-local. Add global/per-tenant limits, bounded
    queue, deadlines, disconnect cancellation and native-resource accounting.
  - Bound embedding concurrency and knowledge bootstrap single-flight as well
    as generation. Retain capacity until native execution actually stops.
  - Add structured traces for routing score, retrieval tier, source IDs, tool
    status, load/inference timing, fallback and failure class without raw PII.
  - Build versioned golden/adversarial sets for routing, private-data access,
    injection, fabricated citations, numeric claims and answer abstention.
  - Test real generator API/artifacts/resource ceilings, not only mocked
    generation or the eight-case real email-classifier smoke check.
  - **Acceptance:** cold/warm latency, overload, abort, provider/download failure,
    queue exhaustion and retry recovery on the actual deployment runtime.
  - **Slice landed:** versioned golden/adversarial AI evaluation set
    (`lib/ai/evals.ts`, gated at `GET /api/admin/ai/evals`) covering routing,
    tool-policy boundaries, PII/credential redaction, fabricated citations,
    unsupported numbers, instruction contamination and honest abstention — it
    caught two real routing gaps ("running low", "territories"), now fixed.
    Execution hardening: per-tenant fairness in `InferenceGate`, bounded
    embedding concurrency (2 lanes / 16 queued), generation admission retained
    until native inference stops, and allowlisted structured traces (no
    query/answer content) emitted per copilot answer. A standalone long-lived
    worker (`scripts/ai-worker.ts`, readiness-gated `/health`, bearer auth,
    bounded `/generate` + `/embed`) is available for deployment; the in-process
    path remains the default. Verified by `__tests__/ai-execution.test.ts`.
    Remaining: live cold/warm latency and resource-ceiling certification on
    the deployment runtime.

### 14. Hybrid retrieval and search coverage

- [ ] Make retrieval genuinely hybrid rather than vector-or-fallback.
  - Run authorized vector and indexed lexical retrieval, then fuse ranks.
  - Remove age bias from the bounded 500-recent-document fallback or expose its
    coverage limitation; older correct sources must remain retrievable.
  - Provision/verify Atlas `vec_idx_v3` expiry/kind/org filters, retries/readiness
    and versioned index migration. Global curated knowledge stays separate.
  - **Acceptance:** exact lexical and semantic matches both survive fusion, older
    sources are found, and authorization/expiry hold in both retrieval paths.
  - **Slice landed:** both tiers always run and fuse via reciprocal-rank
    fusion (previously lexical ran only when vector returned nothing); the
    lexical tier prefers an indexed `$text` search (`hybrid_text`, provisioned
    in bootstrap alongside `vec_idx_v3`, verifiable at
    `GET /api/admin/ai/index`) and falls back to a token-matched window over
    all ages — the newest-500 age bias is gone, with the 2000-candidate cap
    reported as `lexicalTruncated` in retrieval metadata instead of silently
    dropping sources. Authorization/expiry filters apply in both tiers;
    tier failures degrade independently by name-only logging. Verified by
    `hybrid-retrieval` + `retrieval-scope` suites. Remaining: live Atlas
    index verification on a real cluster.

## P1 — Production operations and integrations

### 15. Cursor pagination, query/index budgets and read models

- [ ] Replace remaining offset/unbounded reads.
  - Orders, inventory, feedback/errors, promotions/coupons, customer analytics
    and operation-history lists need stable indexed compound cursors.
  - Preserve sort keys and add an `_id` tie-breaker; validate cursor/filter binding.
  - Use indexed tenant search, not unrestricted case-insensitive substring scans.
  - Materialize expensive reporting where needed with reconciled source version,
    freshness, rebuild coordination and explicit completeness.
  - Move DDL/index migration to deployment tooling; production app credentials
    should verify readiness without broad schema-administration privileges.
  - **Acceptance:** bounded response/memory, explain-plan assertions, stale cursor,
    concurrent insert/delete, deep page and million-record synthetic fixtures.
  - **Slice landed:** shared filter-bound keyset cursor library
    (`lib/pagination/cursor.ts`) with `_id` tie-breakers, limit+1 probing and
    regex-aware filter hashes. Migrated to cursor pagination: orders feed,
    inventory, promotion schemes, coupons, errors, feedback, order timeline,
    dealer network, and each order-operation history list (shipments, returns,
    credits, shortages now carry independent cursors instead of arbitrary
    100-row truncation). Matching compound indexes were added in
    `lib/db-indexes.ts`, and the orders/inventory/network/operations UIs now
    use load-more appends. Customer analytics no longer loads up to 100k
    orders into the app process: it runs one server-side `$facet` aggregation
    over the indexed date window (coverage, trends, top-10 frequent/spender
    lists) while preserving the verified booked-snapshot money rules and
    reporting explicit completeness. Verified by `tsc --noEmit` clean;
    focused jest suites for pagination, order command, dealer network,
    operations history, customer analytics, money consistency, db indexes,
    route authorization and product-page errors (50 tests). Remaining:
    live Mongo explain-plan/deep-page/million-record certification and
    concurrent insert/delete verification on real data (UNVERIFIED);
    product/deadstock/price-adjustment reports still scan capped in-process;
    materialized read models and deployment-owned DDL/readiness separation
    remain; substring regex search semantics on orders/inventory/dealers
    still need the indexed-search replacement.
  - **Completion slice:** substring regex search on orders, inventory, and
    dealer network was replaced with indexed prefix ranges over normalized
    keys (`nameKey`/`emailNormalized`/`phoneKey`, `categoryKey`/
    `warehouseKey`, dealer `nameKey`/`dealerCodeKey`/`customerIdKey`) backed
    by compound tenant indexes, maintained by model hooks and a batched
    idempotent backfill. Index DDL is now deployment-owned:
    `scripts/apply-indexes.ts` (`npm run indexes:apply`, admin credentials)
    creates indexes, provisions retrieval indexes, backfills search keys,
    and verifies the critical set; the runtime connector no longer creates
    indexes unless `FLOWPILOT_APPLY_INDEXES=1` (local development), and
    readiness verifies critical indexes read-only. Verified by
    `search-index-deployment` + orders/pagination/dealers/db-indexes/health
    suites and route-filter assertions (prefix ranges, no `$regex`).
    Remaining #15 items are the live ones already recorded: explain-plan/
    million-record certification on a real cluster and materialized read
    models for the remaining capped reports.
  - **Materialized-read-model slice:** product analytics, deadstock report,
    deadstocks, and price adjustment no longer scan up to 100k orders into
    the app process. The daily rollup now carries verified booked minor
    value (`bookedMinor`, snapshot lines only) with freshness timestamps,
    its backfill excludes canceled orders, and full-order cancellation
    reverses the created delta exactly once via a new `order.canceled`
    outbox consumer. Reports read `lib/analytics/read-models.ts` (rollup
    facet aggregates scoped to the catalog) plus a server-side orders
    coverage aggregation, and every response carries explicit completeness:
    source/version, rollup freshness/staleness, and units/booked-minor
    reconciliation against the orders window (`complete:false` when stale
    or mismatched — e.g. legacy rollups before a backfill). Verified by
    `tsc` clean, eslint clean, and jest (`read-models`,
    `deadstock-readmodel-routes`, `money-consistency`, order/outbox suites).
    Remaining #15 work is live-only: explain-plan/million-record
    certification on a real cluster.

### 16. Structured observability, readiness and SLOs

- [ ] Implement telemetry end-to-end, not just console error names.
  - Add OpenTelemetry registration/export behind explicit configuration.
  - Request/job correlation IDs; spans for auth, Mongo, outbox, carrier/integration,
    retrieval, model load and generation.
  - Log only allowlisted/redacted fields; no query bodies, tokens, contacts,
    connection strings or complete provider error/request objects.
  - Health separates process liveness from database/index/job/model readiness.
  - Define latency/error/queue-age SLOs and alert thresholds with owners/runbooks.
  - **Acceptance:** injected faults produce a correlated diagnostic trace and
    explicit degraded state; telemetry failure cannot break business writes.
  - **Slice landed:** vendor-neutral telemetry core
    (`lib/observability/telemetry.ts`) with AsyncLocalStorage correlation
    contexts, nested spans, allowlisted/redacted structured JSON logs
    (error class only — never messages, bodies, tokens, contacts, or
    connection strings), bounded in-process operation metrics, and
    best-effort OTLP/HTTP span export behind explicit
    `OTEL_EXPORTER_OTLP_*` configuration (registered from
    `instrumentation.ts`; export failure is swallowed and never blocks a
    business write). Correlation/trace headers propagate through `proxy.ts`
    and the standalone AI worker. Spans/metrics now cover capability auth,
    Mongo connect/index bootstrap and ping, outbox drains, carrier label
    creation, hybrid retrieval, model/embedding loads, generation, and
    copilot answers; job-processing HTTP endpoints run under an observing
    wrapper that echoes correlation headers and converts throws to a
    generic 500. Health is split: `GET /api/health/live` (process only) and
    `GET /api/health/ready` (database, Atlas/text indexes, oldest due
    outbox/carrier/Shopify queue ages, model readiness, SLO evaluation;
    database down = `not_ready`/503, dependency degradation = explicit
    `degraded`/200). SLO definitions with owners, thresholds, and runbook
    anchors live in `lib/observability/slo.ts` +
    `docs/observability-runbook.md`; admins can read the live snapshot at
    `GET /api/admin/observability`. Verified by `tsc --noEmit` clean;
    focused jest (observability, health routes, capabilities, route
    authorization, auth/workspace, carrier, outbox, retrieval, AI suites —
    91 tests) and a production `next build`. Remaining: live collector
    delivery and fault injection against a real Mongo/worker deployment
    (UNVERIFIED); metrics are an in-process window (multi-instance
    aggregation belongs to the deployment platform); spans cover the paths
    above, not every route handler.

### 17. Backup, retention and verified restore drill

- [ ] Add backup automation and a non-Docker recovery rehearsal.
  - Snapshot consistency across canonical collections and operation/outbox state.
  - Encrypt backup artifacts; keep keys separately and backup files out of Git.
  - Restore only to an explicitly isolated test namespace by default; never
    overwrite the existing remote operational database.
  - Verify counts, hashes, types, indexes, ownership and replay/reconciliation.
  - Define RPO/RTO, retention schedules, rotation/access controls and a gated
    production recovery runbook.
  - **Acceptance:** actual disposable restore proves recovered data; corruption,
    wrong key, interrupted backup/restore and partial output fail safely.
  - **Slice landed:** logical backup/restore tooling in `lib/backup/` plus
    `scripts/backup.ts` / `scripts/restore-drill.ts` (npm:
    `backup:create`, `backup:prune`, `backup:restore-drill`) and a scheduled
    GitHub Actions backup workflow. Snapshots cover the canonical tenant,
    operational, financial, and credential collections (demo/reference
    imports and ephemeral locks/buckets/OAuth states excluded), record
    per-collection counts/SHA-256 hashes, index and Atlas search-index specs,
    and outbox status counts; the create path tries a snapshot transaction
    and otherwise requires explicit `--allow-sequential` with drift warnings
    recorded in the manifest. Artifacts are AES-256-GCM encrypted
    (`BACKUP_ENCRYPTION_KEY` from the secret manager only, fingerprint in the
    authenticated header), written atomically with `0600` permissions to a
    gitignored `BACKUP_DIR`, and never contain key material. Restore defaults
    to an explicitly confirmed isolated test/rehearsal database, refuses the
    source database and non-empty targets, verifies hashes/counts/ownership/
    idempotency/outbox reconciliation and recreated indexes before reporting
    success, drops the disposable target afterwards, and gates production
    recovery behind `ALLOW_PRODUCTION_RESTORE=1` plus the runbook in
    `docs/backup-restore-runbook.md`. Retention is GFS (daily 14d, weekly 8w,
    monthly 6mo) with RPO 24h / RTO 4h targets and a per-collection retention
    classification. Verified by `tsc --noEmit` clean, eslint clean on the new
    files, a prune dry-run smoke command, and jest
    (`backup-restore` + migration-framework + db-indexes + health/
    observability suites — 37 tests) covering round-trip restore into a
    disposable Db, wrong-key/tamper/truncation/hash failures, ownership and
    idempotency reconciliation, target isolation, production gating, and
    retention pruning. Remaining: executing the drill against a live Mongo
    cluster and a real collector/object store (UNVERIFIED — no disposable
    Mongo available in this environment); very large databases may exceed
    transaction-snapshot limits and need the platform snapshot path noted in
    the runbook.

### 18. Load, resilience and browser/accessibility certification

- [ ] Add reproducible load/fault tooling with no Docker requirement.
  - Seed isolated synthetic tenants/catalog/orders; never copy private production
    data into fixtures or public CI artifacts.
  - Exercise contention for the last unit, concurrent returns/cancellation,
    issuance/outbox races and large catalog/report pages.
  - Record latency percentiles, error/timeout rates, memory, query volume and
    queue depth; compare against declared budgets.
  - Add real browser keyboard/mobile checks for remaining dialogs, forms,
    permissions, pagination, uncertain retries and tracking error states.
  - Replace four skipped integration placeholders with real acceptance tests.
  - **Acceptance:** documented repeatable commands, adversarial multi-tenant
    fixtures, controlled dependencies and no unsupported “load-certified” claims.
  - **Slice landed:** deterministic load/fault harness in `lib/load/` with a
    synthetic-only seed/store (`synthetic-*` tenants, `@example.test`
    customers; production-like fixtures are rejected), a bounded-concurrency
    runner with timeouts, and metric/budget evaluation (p50/p95/p99/max,
    error/timeout rates, query volume, queue-depth start/max/end, RSS
    change). `npm run load:certification` executes last-unit contention,
    concurrent return+cancellation, coupon-issuance/outbox exactly-once
    races, multi-tenant isolation, and deep keyset pagination over a large
    catalog against the canonical command semantics, and `--url` mode
    measures a running deployment’s liveness endpoint against the same
    budgets. The four skipped integration placeholders in `api-routes` were
    replaced with real route-handler acceptance tests
    (`integration-acceptance.test.ts`: feedback/errors end-to-end, 120
    concurrent feedback writes with bounded cursor reads, 100 concurrent
    error logs). Browser coverage: a Playwright-core script
    (`scripts/browser-certification.ts`, system Chrome, no browser download)
    certifies the public surfaces at desktop and 390px mobile widths —
    landing load, Tab focus reachability, horizontal overflow, mobile
    sign-in navigation, tracking error state + focusable exit, sign-in form
    controls, and `/api/health/live` — while authenticated dialog keyboard
    flow (Escape/focus restore), uncertain-retry idempotency, permissions,
    and load-more pagination remain covered by the jsdom suites
    (AppShell accessibility, stock-ledger retry, product-page errors, and a
    new ConfirmDialog/tracking certification suite). Commands, budgets, and
    claim boundaries are documented in `docs/load-certification.md`; reports
    carry an explicit `claimBoundary` so synthetic/liveness runs are never
    presented as production load certification. Verified by `tsc --noEmit`
    clean, eslint clean on the new files, synthetic certification exit 0,
    HTTP mode against a locally built server (200 requests, p95 ≈ 100ms, 0%
    errors), the real-browser script passing all 10 checks, and jest
    (load harness + integration acceptance + api-routes + accessibility/
    stock/product suites — 47 tests). Remaining: authenticated staging load
    runs and signed-in real-browser passes (UNVERIFIED — no staging
    credentials or disposable Mongo in this environment); the synthetic
    store models canonical semantics in-process rather than measuring the
    production Mongo path.

### 19. ERP/WMS/accounting adapter framework

- [ ] Implement an actual adapter boundary and durable sync.
  - Versioned DTOs for products, stock, orders, shipments, returns and credit memos.
  - Explicit source-of-truth rules, external IDs, mapping and conflict resolution.
  - Encrypted per-workspace credentials, least-privilege scopes, signed webhook
    verification, SSRF-safe configured endpoints and safe secret rotation.
  - Outbound jobs use provider idempotency keys, checkpoints, retries/backoff,
    dead letters and operator reconciliation. Missing configuration is not success.
  - Importers call canonical commands instead of writing tables directly.
  - Record money/currency/unit/timezone conversions and original source lineage.
  - **Acceptance:** fake-provider contract tests for timeout-after-success,
    duplicate/out-of-order webhook, rate limits, partial batch, schema change and
    cross-tenant external-ID collision; live sandbox checks only after keys.
  - **Slice landed:** adapter framework in `lib/adapters/` — versioned DTOs
    (v1) for products, stock, orders, shipments, returns, and credit memos
    with quantity/money/timezone conversion lineage (future schema versions
    rejected); explicit per-object source-of-truth and conflict rules;
    per-workspace encrypted credentials (`integration_credentials`, AES-256-GCM
    bound to workspace/provider/purpose) with least-privilege scopes and
    key rotation via previous-key fallback; SSRF-safe endpoint validation
    (HTTPS, DNS answers must be public) and HMAC webhook/request signing;
    durable leased `adapter_sync_jobs` with provider idempotency keys,
    checkpointed partial batches, exponential/Retry-After backoff, dead
    letters, operator requeue/reconciliation, and missing-configuration
    refusals (503, jobs stay queued); signed inbound webhooks with receipt
    dedupe and per-object sequence ordering; and importers that call the
    canonical stock/shipment/return commands (never direct table writes).
    HTTP surfaces: credential admin (`/api/admin/adapters`), job processing
    (`/api/admin/adapters/process`), reconciliation/requeue
    (`/api/admin/adapters/jobs`), and signed webhook ingress
    (`/api/webhooks/adapters/<provider>`), with indexes and backup coverage
    for the new collections. Contract documented in
    `docs/adapter-framework.md`. Verified by `tsc --noEmit` clean, eslint
    clean on the new adapter surfaces, and jest
    (`adapter-framework` + capabilities + route authorization + backup +
    carrier + Shopify/Google credential suites — 69 tests) covering DTO
    conversions, schema rejection, credential encryption/rotation/scopes,
    SSRF refusal, signature tolerance, timeout-after-success dedupe,
    rate-limit scheduling, partial-batch checkpoints, dead-letter/requeue,
    duplicate/out-of-order webhooks, cross-tenant external-id isolation, and
    canonical importer deltas. Remaining: live sandbox checks against a real
    ERP/WMS/accounting provider (UNVERIFIED — no provider keys/endpoints in
    this environment); product/order/credit-memo inbound events record
    mappings/lineage only, with creation/settlement staying in their
    existing canonical flows.

### 20. Dependency/lint debt and final release gates

- [ ] Triage remaining dependency findings and repair repository-wide lint.
  - Upgrade vulnerable packages with compatibility/native-model regression
    checks; do not use indiscriminate `npm audit fix --force`.
  - Replace legacy `any` with model/DTO/aggregation types, fix render purity and
    unused/dead code without weakening lint rules to claim success.
  - Upgrade/pin supported GitHub Actions runtimes; remove advisory lint
    `continue-on-error` only once lint actually passes.
  - Require typecheck, unit/component/fault tests, classifier/runtime tests,
    build, lint and relevant acceptance checks before release.
  - **Acceptance:** clean required checks on the final commit and an evidence-based
    release checklist. No deployment, live integration or restore certification
    is inferred from a successful compile.
  - **Slice landed:** repository-wide lint repaired without weakening rules
    (298 problems → 0: explicit-`any` replaced with model/DTO/`Document`
    types, unused imports/vars and dead reads removed, render-purity and
    internal-navigation findings fixed); the advisory lint
    `continue-on-error` was removed from `.github/workflows/verify.yml` now
    that `npm run lint` is green. Dependencies triaged from 35 audit findings
    (3 critical/16 high/16 moderate) to 4 high, all dev-only in the
    Jest/jsdom/parse5 chain: non-breaking `npm audit fix` within ranges
    (Next 16.5.3 — also clearing the build security advisory — Mongoose
    9.13.6, Axios 1.23), Transformers 3.8.1 → 4.3.2 (classifier 8/8 + AI
    suites green), and ExcelJS transitive overrides (`unzipper`, `uuid`) with
    a local streaming-reader type. The Jest 30 stack was evaluated and
    reverted (it grew findings to 22 via a new glob/minimatch chain while
    jsdom stayed flagged); the residual is documented in
    `docs/dependency-triage.md`. Final gate on this commit: `npm run verify`
    green (typecheck + 91 jest suites / 554 tests + classifier 8/8 +
    production build), `npm run lint` clean, and two stale test expectations
    updated (carrier cron in `vercel.json`, proxy passthrough since #16).
    `docs/RELEASE_CHECKLIST.md` now records lint/dependency status honestly.
    Remaining by design: live deployment verification (real Clerk orgs,
    transaction-capable Mongo, provider sandboxes, staging load/browser
    passes) stays UNVERIFIED in earlier items — a green compile/test gate is
    not production certification.

## Suggested dependency order

1. Reconciliation + outbox/projection correctness + complete authorization.
2. Allocation/partial cancellation + carrier/return settlement + exceptions.
3. Monetary consistency + demand coverage/forecast certification.
4. AI erasure/evaluation + long-lived execution/retrieval.
5. Deployment/index tooling + observability + backup/restore + load/browser tests.
6. ERP/WMS/accounting adapters and their live sandbox acceptance.

Update this file after each verified slice. Record the commit/check evidence;
do not check off runtime-dependent items merely because an API stub exists.
