# ERP/WMS/accounting adapter framework

Owner: integrations. Last reviewed: 2026-12-25.

## Boundary

Providers (ERP, WMS, accounting, carriers) speak versioned DTOs
(`lib/adapters/dto.ts`, schema v1) to this framework; the framework maps them
to canonical FlowPoint commands. Importers never write tables directly:

- `stock.updated` → on-hand delta via `executeStockCommand` (adjustment,
  deterministic event key from provider + external id + sequence).
- `shipment.created` → `createShipment` (which fulfils stock, enqueues the
  carrier label job, and notifies inside its transaction).
- `return.requested` → `requestReturn`.
- `product.updated`, `order.updated`, `credit_memo.updated` → mapping and
  lineage are recorded; catalog/order creation and credit settlement stay in
  their existing canonical flows, so no second writer is introduced.

## Source of truth

`SOURCE_OF_TRUTH` in `lib/adapters/mappings.ts` is the contract:

| Object | System of record | Conflict rule |
| --- | --- | --- |
| Product | Provider | Newer revision wins catalog fields; local SKU identity never changes. |
| Stock | Provider observation | Applied as a canonical adjustment delta; equal-revision divergence conflicts. |
| Order | Provider (existence/lines) | Local fulfilment status always wins locally. |
| Shipment | Carrier/WMS | Tracking facts win; local dispatch is the only fulfilment writer. |
| Return | Split | Provider owns existence/reason; local receipt quantities win. |
| Credit memo | Split | Provider owns amount/reference; local settlement state wins until confirmed locally. |

Equal `updatedAt` with different payload hashes resolves to `conflict`
(never a silent overwrite) and requires operator reconciliation.

## Credentials, scopes, rotation

Per-workspace credentials live in `integration_credentials` under
`provider = adapter:<providerId>`. API and webhook secrets are AES-256-GCM
encrypted with `INTEGRATION_ENCRYPTION_KEY` (canonical base64, 32 bytes),
bound by AAD to workspace + provider + purpose, and never returned by the
admin API (metadata only). Configure via `POST /api/admin/adapters`
(admin capability); the endpoint URL is SSRF-validated at save and at use
(HTTPS, no embedded credentials, DNS answers must all be public; loopback
HTTP is development-only).

Least-privilege scopes are enforced per object/direction by
`requiredScope`/`assertAdapterScopes` (e.g. outbound stock needs
`stock:write`, inbound stock needs `stock:read`).

Rotation: set `INTEGRATION_ENCRYPTION_KEY_PREVIOUS` to the old key, set
`INTEGRATION_ENCRYPTION_KEY` to the new key, then
`POST /api/admin/adapters {"action":"rotate","providerId":"..."}`.
Decryption tries both keys; rotation re-encrypts under the new key and
records `rotatedAt`/`keyFingerprint`. Remove the previous key only after
every credential reports the new fingerprint.

## Outbound sync jobs

`adapter_sync_jobs` are durable and leased (120s) with a unique
`(orgId, providerId, idempotencyKey)`. Processing
(`POST /api/admin/adapters/process`, service capability) requires a
configured credential — missing configuration returns 503 `configured:false`
and leaves jobs queued. The generic HTTP provider sends the job idempotency
key verbatim plus an HMAC signature over the body; timeout-after-success
retries therefore return the provider's original result instead of minting a
duplicate. Rate limits honour `Retry-After` scheduling, other failures use
exponential backoff (1s doubling to 15m), and exhausted jobs dead-letter for
operator requeue (`POST /api/admin/adapters/jobs`, `{jobId}`) after review
via the reconciliation summary (`GET /api/admin/adapters/jobs`). Batch
payloads checkpoint `completedExternalIds`; partial results retry only the
remaining items under the same job idempotency key.

DTO lineage is preserved end to end: every parsed DTO carries provider,
workspace, schema version, external id, received-at, and human-readable
conversion records for quantity (kg↔g, dozen↔each, box/case via packSize),
money (FX conversions require an explicit rate), and timezone normalization
(naive date-times require an explicit IANA zone).

## Inbound webhooks

`POST /api/webhooks/adapters/<providerId>` is signature-verified
(`x-adapter-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`,
5-minute tolerance) against the credential selected by
`provider + externalAccountId`. `adapter_webhook_receipts` dedupe completed
events, per-object sequences drop stale/out-of-order deliveries, and handler
failures mark the receipt failed so provider redelivery is safe. Unknown
event types are acknowledged and logged, never retried forever. Future DTO
versions are rejected as schema errors (400) rather than guessed.

## Verification boundary

`__tests__/adapter-framework.test.ts` exercises the full contract against a
fake provider and disposable in-memory Db: timeout-after-success,
rate-limit scheduling, partial-batch checkpoints, dead-letter/requeue,
duplicate/out-of-order webhooks, schema rejection, cross-workspace external
id isolation, credential encryption/rotation, SSRF refusal, and canonical
importer deltas. Live sandbox checks run only with real provider keys and
endpoints configured per workspace.
