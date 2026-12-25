# Load, resilience and browser certification

Owner: platform. Last reviewed: 2026-12-25.

## Synthetic scenario certification (no Docker, no production data)

```bash
npm run load:certification -- --seed=42 --concurrency=16 --out=load-report.json
```

Runs deterministic synthetic tenants/catalogs/orders through the canonical
command semantics in `lib/load/` (`synthetic-*` tenant ids and
`@example.test` customers only; `assertSyntheticDataset` refuses
production-like fixtures). Scenarios:

- last-unit contention (exactly one of N concurrent reservations wins),
- concurrent return + cancellation on the same order lines,
- coupon issuance duplicates and two racing outbox drainers (each event
  processed exactly once),
- multi-tenant isolation on a shared SKU,
- deep keyset pagination over a large catalog (every item visited exactly
  once, pages bounded).

Each scenario records latency percentiles (p50/p95/p99/max), error/timeout
rates, query volume, queue-depth start/max/end, and RSS change, then compares
against budgets (p95 ≤ 1000ms, errors ≤ 1%, timeouts ≤ 1%, RSS growth
≤ 256MB by default). Exit code is non-zero on any invariant or budget
failure. This mode certifies the harness semantics only — it does **not**
certify production Mongo, network, or provider latency.

## HTTP-mode checks against a staging deployment

```bash
npm run build
npm run start -- -p 3217
npm run load:certification -- --url=http://127.0.0.1:3217 --requests=200 --concurrency=20
```

Measures the unauthenticated `/api/health/live` endpoint and reports the
same budget shape with `mode: "http"`. Authenticated endpoint load requires
staging credentials provided through the environment by the operator; never
run load checks against production or with copied production data.

## Real-browser checks (public surfaces)

```bash
npm run browser:certification -- --url=http://127.0.0.1:3217
```

Uses Playwright-core with the system Chrome (`CHROME_PATH` overrides the
bundled-browser lookup) at desktop (1280px) and mobile (390px) viewports:
landing load/heading, Tab keyboard focus reachability, horizontal overflow,
mobile sign-in navigation, the public tracking error state and its
focusable exit action, visible sign-in form controls, and the liveness
endpoint. Authenticated dialogs, forms, pagination, permissions, and
uncertain-retry flows are covered by the jsdom suites
(`AppShell.accessibility`, `stock-ledger-page`, `product-page-errors`,
`certification-accessibility`); they are not impersonated in the browser
script.

## Required evidence discipline

Reports must keep their `mode`/claim-boundary fields. A green synthetic or
liveness run is **not** a production load certification; deployment-level
claims require the HTTP mode (or stronger authenticated staging runs) plus
the observability snapshot from `/api/admin/observability`.
