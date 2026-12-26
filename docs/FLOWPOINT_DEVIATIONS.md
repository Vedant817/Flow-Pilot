# Flow Point build deviations

The build spec was written against commit `859ea1e` (Next.js 15, React 18,
demo schemas). This checkout is Next.js 16 / React 19 with working
multi-tenant order, inventory, email and promotion features. Where the spec
would overwrite working product surface, the implementation follows its intent
with an additive change. Every deviation is recorded here.

| Spec section | Deviation | Reason |
|---|---|---|
| §4.3 `inventory` and `orders` collections | New models write to `flowpoint_inventory` and `flowpoint_orders` (`models/FlowInventory.ts`, `models/FlowOrder.ts`) | The existing `inventory` and `orders` collections back the live distributor product. Replacing their schemas would destroy working features and data. |
| §11 folder layout | App root is the repository root, not `flow-pilot/`; models live in `models/`, tests in `__tests__/` | Matches the current checkout layout. |
| §3 navigation, §12 M3 graveyard | Legacy nav is retained; Flow Point adds a `Flow Point` group (Today, Connect, Settings) | Removing the working distributor/email/promotion surfaces (including the copilot) would break a shipped product. The spec screens exist additively. |
| §5.5 Shopify sync via Inngest | OAuth and webhooks enqueue `shopify_jobs` documents; a leased worker (`lib/shopify/jobs.ts`) drains them via `POST/GET /api/admin/shopify/process`. No Inngest deployment is required | `INNGEST_*` is not configured. The route still performs no product/order sync inline, and jobs carry bounded retries. |
| §5.5 reconcile | `POST /api/admin/shopify/process` with `{reconcile:true}` (or a cron GET) enqueues a full bootstrap for the workspace's active shop, then drains. The 6-hourly sweeps (Shopify + carrier) run from GitHub Actions (`.github/workflows/cron-sync.yml`), not Vercel Cron | Vercel Hobby limits cron jobs to daily frequency, which failed production deploys; GitHub Actions scheduled workflows carry the 6h cadence with the same `CRON_SECRET` bearer auth. |
| §5.4 mandatory privacy webhooks | `customers/data_request` and `customers/redact` are receipted and acknowledged (no customer PII is stored); `shop/redact` deletes the workspace's Flow Point documents and connection | Required for App Store apps; the spec's topic list omitted them. |
| §5.4 webhook processing | `app/uninstalled` revokes the stored token in the webhook handler after HMAC verification | No worker is running yet. Leaving the token queued would keep a disconnected shop's credential. |
| §5.2 offline token | The token request sends `expiring=1` and stores the refresh token encrypted with a separate `refresh` purpose. The sync worker refreshes an access token inside the 60s skew window and persists rotated tokens (`lib/shopify/sync.ts`) | Shopify CLI docs require expiring offline tokens for new apps. No live shop was connected before the purpose was added to the encryption context, so no old ciphertext is in use. Live rotation is UNVERIFIED (no test store connected). |
| §16 `TOKEN_ENCRYPTION_KEY` | Falls back to `INTEGRATION_ENCRYPTION_KEY` when the Shopify key is unset | That key is already the workspace secret for encrypted integration credentials. |
| §7.7 Stripe billing | Implemented as specified (Checkout, portal, signed webhooks, `OrgBilling`). For a **public** App Store listing, Shopify App Pricing is required instead — that distribution decision is still open (see final enterprise review) | Code follows the locked spec; go-to-market must choose the billing route before listing. |
| §5 catalog data | Open Food Facts, Open Prices, Frankfurter, and data.gov.in rows live in `reference_*` collections | Those rows are public reference data with attribution. They are not Shopify catalog data and are not written into tenant inventory or orders. |
| §6 `inrAtRisk` naming | Keep the spec formula but label the metric "cost value exposed", not "recovered cash" | Click/export events do not prove cash recovery. |
| §6.1 velocity | Velocity is computed against the recompute clock (90-day window ending at sync time), not the wall clock | Replaying a historical sync must score demand as of that sync; the shared deadstock helper reads the real clock. |

## Verification boundary

No live Shopify, Stripe, Inngest or PostHog call is claimed. Unit and
integration checks use local fixtures only. Live certification still requires
a test store with the Phase 0 scopes, Stripe test keys and a deployed
webhook endpoint.
