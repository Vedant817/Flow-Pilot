# Observability runbook

Owner: platform (see per-SLO owners below). Last reviewed: 2026-12-25.

## Signals

- **Traces/spans:** `lib/observability/telemetry.ts` emits OpenTelemetry-shaped
  spans over OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` (or
  `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set. Export is best-effort,
  fire-and-forget with a 1s timeout: telemetry failure never blocks or fails a
  business write. Registration happens once from `instrumentation.ts`.
- **Logs:** structured one-line JSON via `logEvent`/`logError`. Only
  allowlisted fields are serialized (operation, outcome, status, duration,
  org/workspace id, capability, provider/model identifiers, integer counts).
  Error *messages*, stacks, request/query bodies, tokens, contacts, connection
  strings, and provider payloads are never logged — errors are recorded by
  class name only (`errorClass`).
- **Correlation:** every observed HTTP/job operation carries `x-correlation-id`
  (echoed on responses) and a W3C-style trace id. Proxy propagation injects
  both headers for downstream handlers; the standalone AI worker accepts the
  same headers.
- **Metrics:** in-process operation counters/durations exposed to admins at
  `GET /api/admin/observability` (no tenant payload beyond workspace ids
  already used as operational identifiers internally).

## Probes

- `GET /api/health/live` — process liveness only. Dependency failures do not
  fail liveness.
- `GET /api/health/ready` — database ping, retrieval indexes
  (`vec_idx_v3` + `hybrid_text`), oldest due queue ages
  (outbox/carrier/Shopify), model readiness (AI worker `/health` when
  `AI_WORKER_URL` is set, otherwise in-process warm state), and the SLO
  evaluation. Database down returns `not_ready` with HTTP 503; dependency
  degradation returns `degraded` with HTTP 200 so operators can distinguish
  "down" from "serving degraded".

## Configuration

| Variable | Meaning |
| --- | --- |
| `OTEL_SERVICE_NAME` | `service.name` resource attribute (default `flowpilot`). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Collector base URL; spans POST to `<endpoint>/v1/traces`. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full traces URL; takes precedence. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Comma-separated `key=value` headers for the exporter. Never log these. |
| `TELEMETRY_CONSOLE` | Set `false` to suppress structured console logs. |
| `AI_WORKER_URL` | When set, model readiness polls the worker `/health`. |

## SLOs and alerts

Thresholds are evaluated in `lib/observability/slo.ts` against the in-process
metric window plus live queue ages.

### HTTP availability

Owner: platform. Alert when `http.availability` breaches (>1% 5xx of observed
HTTP operations). First checks: recent deploy, database ping on
`/api/health/ready`, upstream provider errors by class (never payloads).

### HTTP latency

Owner: platform. Alert when `http.latency_p95` breaches (>1000ms). First
checks: slowest operations in `GET /api/admin/observability`, Mongo ping
latency, and any operation stuck behind a lock/lease.

### Outbox queue age

Owner: platform. Alert when `jobs.outbox_queue_age` breaches (>5 minutes for
the oldest due event). First checks: cron/process endpoint health
(`POST /api/admin/outbox/process`), failed-event counts in the admin outbox
queue, and whether leases are expiring (`lease_lost` outcomes).

### Carrier queue age

Owner: integrations. Alert when `jobs.carrier_queue_age` breaches (>15
minutes). First checks: carrier cron sweep authorization, provider error
classes in structured logs, and terminal `failed` label jobs in the admin
queue.

### Shopify queue age

Owner: integrations. Alert when `jobs.shopify_queue_age` breaches (>15
minutes). First checks: Shopify sync cron, connection freshness on the
scoreboard, and job attempts/backoff state.

### AI copilot errors

Owner: ai-platform. Alert when `ai.copilot_error_rate` breaches (>5%). First
checks: model readiness on `/api/health/ready`, AI trace failure classes, and
admission queue saturation (`InferenceGate` stats).

### AI generation latency

Owner: ai-platform. Alert when `ai.generation_latency_p95` breaches (>30s).
First checks: worker warm state, admission queue depth, artifact download
failures by error class, and host CPU/memory pressure.

## Injected-fault expectations

- Killing the database flips readiness to `not_ready` (503) with
  `checks.database.errorClass` set; liveness stays `ok`.
- Stopping the AI worker (with `AI_WORKER_URL` set) flips
  `checks.model` to `degraded` and overall readiness to `degraded` while the
  deterministic copilot fallback keeps serving.
- A down OTLP endpoint changes nothing user-visible: spans are dropped,
  business operations continue, and only an exporter absence is observable in
  the trace backend.
