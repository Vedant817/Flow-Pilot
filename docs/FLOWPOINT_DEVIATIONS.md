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
| §5 Shopify sync via Inngest | Not implemented yet; requires `INNGEST_*` credentials and a test shop | Will be implemented with mocked contract tests first, then certified against a real test store. |
| §6 `inrAtRisk` naming | Keep the spec formula but label the metric "cost value exposed", not "recovered cash" | Click/export events do not prove cash recovery. |

## Verification boundary

No live Shopify, Stripe, Inngest or PostHog call is claimed. Unit and
integration checks use local fixtures only.
