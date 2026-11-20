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
| §3 navigation, §12 M3 graveyard | Legacy nav is not removed yet | Item to be done as a separate verified step once Flow Point screens exist. Removing it now would leave no functional product. |
| §7.7 Stripe billing | Not implemented yet; spec's Stripe Checkout conflicts with public Shopify App Store billing rules | Distribution decision must be made and recorded before billing code (see final enterprise review). |
| §5.5 Shopify sync via Inngest | OAuth and webhooks enqueue `shopify_jobs` documents and do not call Inngest | `INNGEST_*` is not configured. The route still performs no product/order sync inline. |
| §16 `TOKEN_ENCRYPTION_KEY` | Falls back to `INTEGRATION_ENCRYPTION_KEY` when the Shopify key is unset | That key is already the workspace secret for encrypted integration credentials. |
| §5.4 webhook processing | `app/uninstalled` revokes the stored token in the webhook handler after HMAC verification | No worker is running yet. Leaving the token queued would keep a disconnected shop's credential. |
| §5.2 offline token | The token request sends `expiring=1` and stores the refresh token encrypted with a separate `refresh` purpose | Shopify CLI docs require expiring offline tokens for new apps. No live shop was connected before the purpose was added to the encryption context, so no old ciphertext is in use. Refresh rotation is not implemented yet. |
| §5 catalog data | Open Food Facts, Open Prices, Frankfurter, and data.gov.in rows live in `reference_*` collections | Those rows are public reference data with attribution. They are not Shopify catalog data and are not written into tenant inventory or orders. |
| §6 `inrAtRisk` naming | Keep the spec formula but label the metric "cost value exposed", not "recovered cash" | Click/export events do not prove cash recovery. |

## Verification boundary

No live Shopify, Stripe, Inngest or PostHog call is claimed. Unit and
integration checks use local fixtures only.
