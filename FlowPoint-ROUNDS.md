# Flow Point — War Room Rounds (Founder Brief)

| Field | Value |
|-------|-------|
| **Audience** | Founder (Vedant Mahajan) |
| **Companion** | `/workspace/FlowPoint-BUILD_SPEC.md` (engineer SoT) |
| **Repo** | [Vedant817/Flow-Pilot](https://github.com/Vedant817/Flow-Pilot) · app in `flow-pilot/` |
| **Updated** | 2026-09-24 IST · through **War Room Round 2** |

---

## Round 0 — Repo dig (what we actually have)

**Ref analyzed:** `859ea1e` (local clone + GitHub MCP). Full notes: `/workspace/flow-point-repo-brief.md`.

### Stack (real)
- Next.js **15.1.7** App Router, React 18, Tailwind, shadcn, **Clerk**, **MongoDB/Mongoose** (`store_db`)
- Deadstock engine already coded: `flow-pilot/lib/deadstock-utils.ts` (velocity, turnover, age, demand trend, seasonality, financial impact, ABC helpers)
- Jest present; Vercel analytics deps

### Product shape today (demo)
- Tabs: Orders, Inventory (+ forecasting/price/deadstock), Analytics, Errors, Feedback, **Chatbot**
- **Gmail → Pub/Sub → Gemini → Order/Feedback** pipeline exists but is single-tenant / unverified webhook
- Models **lack `orgId` / userId** — any signed-in user sees whole DB
- **No Shopify**, no Stripe, no multi-tenant SaaS

### Keep vs cut (input to R1/R2)
| Keep as modules | Defer / hide from v1 |
|-----------------|----------------------|
| `lib/deadstock-utils.ts` | `lib/chatbot.ts` + chatbot UI |
| `lib/mongodb.ts` connect pattern | Gmail webhook GTM |
| Clerk middleware pattern | Errors / Feedback / kitchen-sink analytics as nav |
| shadcn + App Router | Fortune-500 / SOC2 / “500+ integrations” landing claims |

### Honest maturity
Strong hackathon/MVP ops console. **Not** SaaS-ready until tenancy, Shopify sync, verified webhooks, billing.

---

## Round 1 — War Room locks (product wedge)

| Decision | Lock |
|----------|------|
| Public name | **Flow Point** / Flow Pilot |
| Beachhead | **Shopify D2C India** |
| Paid job | Mon/Tue **inventory cash scoreboard** — C/slow kill-markdown **and** A-mover stockout protect — **one board** |
| Price | **₹5,000–10,000/mo** |
| Cut from v1 lead | Chatbot, sentiment, voice, kitchen-sink analytics, Errors-as-product |
| Act v1 | Shopify Admin **deep-link** OR one-click **CSV/WhatsApp export**; **no fake Done**; **Snooze requires reason** |
| Write-back (discounts/POs API) | **Phase 1** |
| North-star | **Recoverable ₹ acted on** (deep-link opened or export fired) |
| Phase 0 tech | Shopify sync + **orgId** tenancy + persist **abcClass** + **INR-at-risk** from deadstock-utils |

---

## Round 2 — War Room locks (build contract)

### CEO — non-goals kill list
No chat / voice / sentiment / errors / Gmail / multi-channel / write-back / fake Done / AI-ops GTM.  
**v1 =** Shopify D2C scoreboard + deep-link/export + **Stripe Pro** only.

### CTO
- Shopify Admin **GraphQL `2026-07`**; scopes: `read_products`, `read_inventory`, `read_orders`, `read_locations`
- Webhooks: `app/uninstalled`, `shop/update`, `products/update|delete`, `inventory_levels/update`, `orders/create|updated|cancelled`; **HMAC**; process via **Inngest never inline**
- Schema: **ShopConnection**, **Inventory** (`unitCostInr`, `costSource: shopify|csv|missing`), thin **Order**, **ActionEvent**
- APIs: `GET /api/scoreboard`, `POST /api/actions`, `POST /api/costs/csv` (**Free**)
- Graveyard chatbot/Gmail; **relative `/api` only**; Inngest concurrency/rate limits
- Trust: `freshnessMinutes > 360` **or** sync unhealthy → `recommendationsActive: false`
- **`inrAtRisk` only if `costSource != missing`**; **never** use `priceInr` as cost

### Product
Acceptance criteria weeks **W3–W7** (see BUILD_SPEC §13); Free/Pro gates; PostHog events including **`cost_csv_uploaded`**.

### Growth / YC
Traction story = **₹ acted on** (deeplink + export) + **`pro_subscribed`** + **connect → Act within 7 days**.

### Domain
Freshness **green/amber/red**; every row has a **reason line**; **missing cost blocks Act**.

### Security
**Contract v2 L1–L7** in force (tenant isolation, webhook HMAC, secrets, AuthZ, rate limits, PII minimization, audit). Numeric RPM tables may tighten in Round 3 (**TODO** only where labeled).

---

## What “done” looks like for Phase 0

1. India Shopify D2C shop connects in minutes  
2. Mon/Tue board shows A-protect + C-kill with ₹ at risk (after cost CSV if needed)  
3. Operator clicks Act → Admin or export; we record ₹ acted on  
4. Stale data (>6h) clearly disables trusted recommendations  
5. Pro converts via Stripe; Free still useful but capped  

**Implementers:** follow `FlowPoint-BUILD_SPEC.md` without reopening killed scope.

---

*Rounds 0–2 closed for Phase 0 coding start.*
