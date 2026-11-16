# Flow Point — Developer Build Specification

| Field | Value |
|-------|-------|
| **Title** | Flow Point (Flow Pilot) — Phase 0 / v1 Build Spec |
| **Version** | `1.0.0-r2` |
| **Status** | **LOCKED** — implement as written; clarifying questions only for Security Round 3+ TODOs |
| **Owners** | Product: Founder (Vedant Mahajan); Eng implementer: whoever owns `Vedant817/Flow-Pilot` |
| **Related repo** | https://github.com/Vedant817/Flow-Pilot (`main` @ `859ea1e` baseline dig) |
| **App root** | `flow-pilot/` (Next.js 15 App Router package currently named `"frontend"`) |
| **Public brand** | **Flow Point** (product) / **Flow Pilot** (repo & legacy UI strings) |
| **Companion** | `/workspace/FlowPoint-ROUNDS.md` (Round 0–2 decision log) |
| **Spec date** | 2026-09-24 IST |

**Authority:** War Room Round 1 + Round 2 locks override any conflicting README/landing copy in-repo. This file is the single source of truth for Phase 0 coding.

---

## 1. Product summary

### 1.1 One-liner
Mon/Tue inventory **cash scoreboard** for Shopify D2C India: surface **C/slow SKU kill/markdown** (recover ₹) and **A-mover stockout protect** on **ONE board**, then drive **Act** via Shopify Admin deep-link or one-click CSV/WhatsApp export.

### 1.2 Beachhead & pricing
| Item | Locked |
|------|--------|
| Beachhead | Shopify D2C India |
| Paid job | Mon/Tue scoreboard — C-kill + A-protect, one board |
| Pricing | ₹5,000–10,000/mo **Pro** via **Stripe** |
| Free | Connect Shopify + scoreboard (≤10 rows, **no** deeplink/export fields) + cost CSV upload |
| North-star metric | **Recoverable ₹ acted on** = deep-link opened **OR** export fired (`ActionEvent`) |
| YC traction (Growth R2) | Sum of ₹ acted on (deeplink+export) + `pro_subscribed` count + **connect → Act within 7d** conversion |

### 1.3 Phase 0 tech mandate (must ship)
1. Shopify sync (OAuth + GraphQL Admin API `2026-07` + webhooks → Inngest)
2. `orgId` tenancy on every tenant document + every query
3. Persist `abcClass` + compute `inrAtRisk` from existing `flow-pilot/lib/deadstock-utils.ts` (extended, not rewritten)
4. Act = deep-link OR export; **no fake Done**; snooze requires reason
5. Stripe Pro subscription gate

### 1.4 Non-goals (CEO kill list — R1 + R2)
**Do not build, market, or expose in v1 primary nav / GTM:**

| Killed | Rationale |
|--------|-----------|
| Chatbot / voice | Graveyard code; not paid job |
| Sentiment / Feedback product | Not cash scoreboard |
| Errors-as-product | Not cash scoreboard |
| Gmail webhook GTM | Keep code offline; not Phase 0 connector |
| Multi-channel (Woo, Amazon, etc.) | Shopify only |
| Shopify **write-back** (discounts/POs via API) | **Phase 1+** |
| Fake “Done” without Act instrumentation | Trust break |
| Kitchen-sink analytics / AI-ops GTM | Cut |
| Fortune-500 / SOC2 / “500+ integrations” landing claims | Remove or rewrite to honest Shopify D2C India copy |
| Absolute external API base URLs for first-party calls | Use **relative `/api/*`** only |

---

## 2. Personas & JTBD

| Persona | JTBD (when / want / so that) |
|---------|------------------------------|
| **Founder-operator** (Shopify D2C India, ₹50L–5Cr GMV) | Mon/Tue morning / see which SKUs burn cash or risk stockout / act in Shopify Admin or WhatsApp ops chat within 15 min |
| **Ops / inventory lead** | After weekend sales / kill slow SKUs & protect A-movers / avoid tying capital + lost A-sales |
| **Buyer (internal)** | When A-mover days-of-cover low / open Shopify product/inventory Admin / raise PO outside Flow Point (Phase 0) |

**Anti-persona:** enterprise multi-ERP; CX helpdesk; email-order non-Shopify merchants (legacy demo path only).

---

## 3. Information architecture (v1 screens)

Primary nav (replace `components/Sidebar.jsx` tabs):

| Route | Screen | Purpose |
|-------|--------|---------|
| `/connect` | Connect Shopify | OAuth start/callback status; shop domain; last sync |
| `/today` | **Today / Scoreboard** | ONE board: A-protect + C-kill rows; freshness banner; ₹ totals |
| `/sku/[inventoryId]` | SKU detail | Metrics, reason line, cost state, Act / Snooze / Export |
| `/settings` | Settings | Org, plan (Free/Pro), cost CSV upload, Stripe portal, disconnect |
| `/sign-in`, `/sign-up` | Clerk | Keep `(auth)` catch-alls |
| `/` | Marketing | Honest beachhead copy — **no** Fortune-500 claims |

**Hidden / graveyard (routes 404 or redirect to `/today`; code may remain under `graveyard/` or unlinked):**
- `app/(app)/chatbot/**`, `app/api/chatbot/**`, `lib/chatbot.ts`
- `app/(app)/errors/**`, `app/(app)/feedback/**`, `app/(app)/analytics/**` as primary nav
- `app/api/webhook/gmail/**`, `app/api/gmail/**` (not Phase 0 GTM)
- `app/track-order/**` optional keep public but not marketed

**Acceptance (IA):**
- [ ] Sidebar shows only: Today, Connect (if disconnected), Settings
- [ ] Visiting `/chatbot`, `/errors`, `/feedback` redirects to `/today` with no nav entry
- [ ] Landing does not claim Fortune 500 / SOC2 / 500+ integrations

---

## 4. Data model

### 4.1 Tenancy rule
- Clerk **Organizations** → `orgId: string` (Clerk org id)
- **Every** tenant Mongo document includes `orgId`
- **Every** read/write filters `{ orgId }` from auth context — never trust client-supplied orgId alone
- Hard-coded DB name `store_db` (`lib/mongodb.ts`) may stay as cluster DB; **logical tenancy is `orgId` field**, not separate DBs in Phase 0

### 4.2 TypeScript interfaces

```typescript
/** flow-pilot/types/tenant.ts */
export type OrgId = string; // Clerk organization id
export type ShopDomain = string; // e.g. "acme.myshopify.com"

export type CostSource = "shopify" | "csv" | "missing";
export type AbcClass = "A" | "B" | "C";
export type ScoreboardLane = "A_PROTECT" | "C_KILL" | "B_WATCH";
export type SyncHealth = "healthy" | "degraded" | "unhealthy" | "never";

export type ActionKind =
  | "deeplink_opened"
  | "export_csv"
  | "export_whatsapp"
  | "snooze"
  | "cost_csv_uploaded";

export interface ShopConnection {
  _id: string;
  orgId: OrgId;
  shopDomain: ShopDomain;
  shopifyShopId: string;
  /** AES-GCM ciphertext; never log plaintext */
  accessTokenEnc: string;
  scopes: string[];
  installedAt: Date;
  uninstalledAt?: Date;
  status: "active" | "uninstalled" | "error";
  lastSyncAt?: Date;
  lastSyncStatus?: SyncHealth;
  lastSyncError?: string;
  webhookSecretEnc?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface InventoryDoc {
  _id: string;
  orgId: OrgId;
  shopDomain: ShopDomain;
  shopifyProductId: string;
  shopifyVariantId: string;
  shopifyInventoryItemId?: string;
  sku?: string;
  title: string;
  variantTitle?: string;
  locationId?: string;
  quantityOnHand: number;
  /** Selling price INR — NEVER use as cost */
  priceInr: number;
  /** Unit cost INR — required for inrAtRisk */
  unitCostInr?: number;
  costSource: CostSource;
  abcClass: AbcClass;
  velocityScore: number;
  turnoverRatio: number;
  ageDays: number;
  demandTrend: "increasing" | "decreasing" | "stable" | "no_data";
  seasonalPattern: boolean;
  /** Set only when costSource !== "missing"; else omit/null */
  inrAtRisk?: number | null;
  daysOfCover?: number | null;
  lane: ScoreboardLane;
  rankScore: number;
  reasonLine: string;
  snoozedUntil?: Date;
  snoozeReason?: string;
  metricsComputedAt: Date;
  shopifyUpdatedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** Thin order line for velocity — no CX payload */
export interface OrderDoc {
  _id: string;
  orgId: OrgId;
  shopDomain: ShopDomain;
  shopifyOrderId: string;
  shopifyOrderNumber?: string;
  processedAt: Date;
  financialStatus?: string;
  cancelledAt?: Date;
  lineItems: Array<{
    shopifyVariantId: string;
    sku?: string;
    quantity: number;
    priceInr: number;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

export interface ActionEvent {
  _id: string;
  orgId: OrgId;
  shopDomain?: ShopDomain;
  inventoryId?: string;
  shopifyVariantId?: string;
  kind: ActionKind;
  /** ₹ attributed to this Act; 0 for snooze / cost upload */
  inrActedOn: number;
  lane?: ScoreboardLane;
  meta?: Record<string, unknown>;
  actorUserId: string; // Clerk user id
  createdAt: Date;
}

export interface OrgBilling {
  _id: string;
  orgId: OrgId;
  plan: "free" | "pro";
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  status: "none" | "active" | "past_due" | "canceled";
  currentPeriodEnd?: Date;
  updatedAt: Date;
}

export interface SyncCursor {
  _id: string;
  orgId: OrgId;
  shopDomain: ShopDomain;
  resource: "products" | "orders" | "inventory_levels";
  cursor?: string;
  lastSuccessAt?: Date;
  updatedAt: Date;
}
```

### 4.3 Mongo collections & indexes

| Collection | Model file | Indexes |
|------------|------------|---------|
| `shop_connections` | `models/ShopConnection.ts` | `{ orgId: 1 }` unique active; `{ shopDomain: 1 }` unique |
| `inventory` | `models/Inventory.ts` (replace demo schema) | `{ orgId: 1, shopifyVariantId: 1 }` unique; `{ orgId: 1, lane: 1, rankScore: -1 }`; `{ orgId: 1, costSource: 1 }` |
| `orders` | `models/Order.ts` (replace demo schema) | `{ orgId: 1, shopifyOrderId: 1 }` unique; `{ orgId: 1, processedAt: -1 }`; `{ orgId: 1, "lineItems.shopifyVariantId": 1 }` |
| `action_events` | `models/ActionEvent.ts` | `{ orgId: 1, createdAt: -1 }`; `{ orgId: 1, kind: 1, createdAt: -1 }` |
| `org_billing` | `models/OrgBilling.ts` | `{ orgId: 1 }` unique; `{ stripeCustomerId: 1 }` sparse |
| `sync_cursors` | `models/SyncCursor.ts` | `{ orgId: 1, shopDomain: 1, resource: 1 }` unique |
| `webhook_receipts` | `models/WebhookReceipt.ts` | `{ shopDomain: 1, webhookId: 1 }` unique (idempotency) |

**Demo schemas to migrate away:** current `Order` / `Inventory` without `orgId` (name/phone/email order shape; simple inventory). See §13.

**Keep as modules (do not delete):**
- `flow-pilot/lib/deadstock-utils.ts` — velocity, turnover, age, demand trend, seasonality, financial impact, ABC
- `flow-pilot/lib/mongodb.ts` connection cache pattern (change tenancy usage, not the connect helper)
- Clerk `middleware.ts` pattern — extend for org + Shopify webhook public routes
- Next 15 App Router, Tailwind, shadcn (`components/ui/*`)

---

## 5. Shopify integration

### 5.1 API version & client
- **Shopify Admin GraphQL API version: `2026-07`**
- Prefer GraphQL over REST for products/inventory/orders
- All Shopify HTTP from **Inngest functions** (or Node workers invoked by Inngest) — **never** inline heavy sync inside Next route handlers beyond enqueue

### 5.2 OAuth scopes

| Phase | Scopes |
|-------|--------|
| **Phase 0 (locked)** | `read_products`, `read_inventory`, `read_orders`, `read_locations` |
| **Phase 1 (write-back)** | Add write scopes for discounts/POs later — **not in v1** |

### 5.3 OAuth flow
1. `GET /api/shopify/install?shop=` → build authorize URL, store `state` (CSRF) bound to `orgId`+user
2. `GET /api/shopify/callback` → verify `state`, exchange code, encrypt token → upsert `ShopConnection`, register webhooks, enqueue `shopify/bootstrap-sync`
3. Reject install if Clerk user has no active `orgId`

### 5.4 Webhook topics (Phase 0)
| Topic | Use |
|-------|-----|
| `app/uninstalled` | Mark connection uninstalled; stop sync; revoke token storage |
| `shop/update` | Refresh shop metadata |
| `products/update` | Upsert product/variant fields |
| `products/delete` | Soft-delete / remove inventory rows |
| `inventory_levels/update` | Qty on hand |
| `orders/create` | Thin order upsert |
| `orders/updated` | Thin order upsert |
| `orders/cancelled` | Mark cancelled; exclude from velocity |

**Endpoint:** `POST /api/webhooks/shopify` (public in Clerk middleware).

**HMAC:** Verify `X-Shopify-Hmac-Sha256` with app client secret **before** parse/enqueue. On failure → `401`, no enqueue.

**Idempotency:** Persist `X-Shopify-Webhook-Id` in `webhook_receipts`; duplicate → `200` no-op.

**Processing:** Route handler verifies HMAC + idempotency, then **`inngest.send`** only. **Never** run GraphQL sync inline in the webhook handler.

### 5.5 Sync jobs (Inngest)

| Event / function | Behavior |
|------------------|----------|
| `shopify/bootstrap-sync` | Full products + inventory_levels + orders (N days) pagination |
| `shopify/webhook.received` | Topic-specific upsert |
| `shopify/recompute-scoreboard` | Re-run deadstock-utils + ABC + lanes for org |
| `shopify/reconcile` | Periodic (e.g. 6h) catch-up |

**Inngest limits (CTO):**
- Concurrency per `orgId` (e.g. 1 bootstrap, 5 webhook workers)
- Retries with backoff; dead-letter on permanent auth errors
- Respect Shopify rate limits (cost-based); throttle per shop
- Function timeout budget: keep GraphQL pages small; checkpoint cursors in `sync_cursors`

### 5.6 Freshness & trust gate (locked)
```typescript
freshnessMinutes = (now - lastSuccessfulSyncOrWebhookAt) / 60000

recommendationsActive =
  syncHealth !== "unhealthy" &&
  freshnessMinutes <= 360

// If !recommendationsActive:
// - Scoreboard still lists SKUs but Act CTAs disabled OR show banner
// - API returns recommendationsActive: false
```

| freshnessMinutes | UI color | Meaning |
|------------------|---------|---------|
| ≤ 60 | green | Fresh |
| 61–360 | amber | Stale soon |
| > 360 | red | Untrusted — `recommendationsActive: false` |

---

## 6. Scoreboard algorithm

### 6.1 Inputs (from deadstock-utils)
Reuse exports in `flow-pilot/lib/deadstock-utils.ts`:

| Function | Maps to InventoryDoc |
|----------|----------------------|
| `calculateVelocityScore` | `velocityScore` (units/month, 90d) |
| `calculateTurnoverRatio` | `turnoverRatio` |
| `calculateAgeScore` | `ageDays` |
| `calculateDemandTrend` | `demandTrend` |
| `detectSeasonalPattern` | `seasonalPattern` |
| `calculateFinancialImpact` | optional detail; **not** substitute for `inrAtRisk` |
| `performABCAnalysis` | **Do not use as sole ABC for scoreboard** — see §6.2 |

Build `SalesHistoryEntry[]` from thin `OrderDoc.lineItems` per `shopifyVariantId`.

### 6.2 ABC for Flow Point (Phase 0)
Legacy `performABCAnalysis` in deadstock-utils is **deadstock-centric** (high-value slow = A). For the **cash scoreboard**, redefine persisted `abcClass` as **revenue/velocity class**:

| Class | Rule (defaults; tune in constants) | Lane |
|-------|--------------------------------------|------|
| **A** | Top ~20% of 90d unit velocity **or** top ~20% of 90d revenue | Prefer `A_PROTECT` if stockout risk |
| **B** | Middle | `B_WATCH` (shown collapsed / Pro detail) |
| **C** | Bottom ~50% velocity **and** ageDays ≥ 45 **or** turnover low | Prefer `C_KILL` if capital tied |

Implement as `lib/scoreboard/classify.ts` calling deadstock-utils metrics; keep `performABCAnalysis` available for deadstock report parity but **scoreboard uses classify.ts**.

### 6.3 Lane assignment
```typescript
// Pseudocode
if (abcClass === "A" && daysOfCover !== null && daysOfCover < PROTECT_DOC_THRESHOLD) {
  lane = "A_PROTECT";
} else if (abcClass === "C" && (ageDays >= 45 || velocityScore < C_VELOCITY_MAX)) {
  lane = "C_KILL";
} else {
  lane = "B_WATCH";
}
```

`daysOfCover = quantityOnHand / max(velocityScore, ε)` (velocity is units/month → convert to daily).

### 6.4 `inrAtRisk` (locked cost rules)
```typescript
if (costSource === "missing" || unitCostInr == null) {
  inrAtRisk = null; // NEVER fallback to priceInr
} else if (lane === "C_KILL") {
  inrAtRisk = unitCostInr * quantityOnHand; // capital to recover
} else if (lane === "A_PROTECT") {
  // expected lost margin/cost exposure for stockout window — Phase 0:
  inrAtRisk = unitCostInr * max(0, velocityDaily * PROTECT_HORIZON_DAYS - quantityOnHand);
} else {
  inrAtRisk = null;
}
```

**Hard rule:** `priceInr` is never used as cost. Act that requires ₹ attribution is **blocked** when `costSource === "missing"` (Domain R2).

### 6.5 Ranking formula
Higher `rankScore` sorts first within board:

```
rankScore =
  w1 * normalize(inrAtRisk ?? 0) +
  w2 * (lane === "A_PROTECT" ? protectUrgency : killUrgency) +
  w3 * (1 / max(freshnessMinutes, 1))

// Defaults: w1=0.55, w2=0.35, w3=0.10
// Exclude snoozedUntil > now from main list (or sink to bottom)
```

### 6.6 Reason line (Domain R2)
Every row must show a single human reason, e.g.:
- A: `"A-mover · 4 days cover · velocity 120 u/mo · protect stockout"`
- C: `"C-slow · 78 days since sale · ₹1.2L cost tied · markdown/kill"`
- Cost block: `"Cost missing — upload CSV to unlock ₹ Act"`

### 6.7 Freshness SLA
| SLA | Target |
|-----|--------|
| Webhook → inventory qty visible | ≤ 5 min p95 (Inngest) |
| Bootstrap after connect | ≤ 30 min for ≤5k variants |
| Scoreboard recompute after sync | ≤ 5 min |
| Trust cutoff | `freshnessMinutes > 360` ⇒ `recommendationsActive: false` |

---

## 7. API contracts (relative `/api` only)

All routes: Clerk session required (except Shopify webhook + Stripe webhook). Resolve `orgId` server-side from `auth()`.

### 7.1 `GET /api/shopify/install`
Query: `shop` (required)  
Response `302` → Shopify authorize.

### 7.2 `GET /api/shopify/callback`
Query: OAuth params + `state`  
Response `302` → `/connect?status=ok|error`.

### 7.3 `GET /api/sync/status`
```json
{
  "orgId": "org_...",
  "shopDomain": "acme.myshopify.com",
  "status": "healthy",
  "lastSyncAt": "2026-09-24T01:00:00.000Z",
  "freshnessMinutes": 42,
  "recommendationsActive": true,
  "productCount": 1200,
  "inventoryCount": 3400
}
```

### 7.4 `GET /api/scoreboard`
Query: `lane?=A_PROTECT|C_KILL|ALL`, `limit?`, `cursor?`

```json
{
  "recommendationsActive": true,
  "freshnessMinutes": 42,
  "freshnessColor": "green",
  "totals": {
    "inrAtRiskProtect": 125000,
    "inrAtRiskKill": 480000,
    "missingCostCount": 17
  },
  "rows": [
    {
      "inventoryId": "...",
      "title": "Tee / Blue / M",
      "sku": "TEE-BLU-M",
      "lane": "C_KILL",
      "abcClass": "C",
      "quantityOnHand": 200,
      "priceInr": 999,
      "unitCostInr": 350,
      "costSource": "csv",
      "inrAtRisk": 70000,
      "ageDays": 78,
      "velocityScore": 2.1,
      "daysOfCover": 95,
      "reasonLine": "C-slow · 78 days since sale · ₹70,000 cost tied · markdown/kill",
      "rankScore": 0.91,
      "actBlockedReason": null,
      "adminDeepLink": "https://admin.shopify.com/store/acme/products/1234567890"
    }
  ],
  "nextCursor": null
}
```

`actBlockedReason`: `"missing_cost" | "stale_data" | "snoozed" | null`

### 7.5 `POST /api/actions`
```json
// Request
{
  "inventoryId": "...",
  "kind": "deeplink_opened" | "export_csv" | "export_whatsapp" | "snooze",
  "snoozeReason": "waiting on supplier reply",
  "snoozeDays": 7,
  "exportScope": "row" | "lane" | "board"
}

// Response 201
{
  "actionEventId": "...",
  "inrActedOn": 70000,
  "exportPayload": { "csvBase64": null, "whatsappText": "..." }
}
```

**Rules:**
- `snooze` **requires** non-empty `snoozeReason` (min 5 chars) → else `400`
- No `kind: "done"` — **forbidden**
- If `costSource === "missing"` and kind is deeplink/export that attributes ₹ → `422` with `actBlockedReason: "missing_cost"` (deep-link may still open **without** counting ₹ if product chooses; **default locked:** block ₹ Act until cost present; allow deep-link with `inrActedOn: 0` only if explicitly `meta.allowZeroInr: true` — **prefer block**)
- **Locked Domain interpretation:** missing cost **blocks Act** (both deeplink attribution and export) until CSV/cost present
- Persist `ActionEvent`; emit PostHog

### 7.6 `POST /api/costs/csv` (**Free tier allowed**)
`multipart/form-data` file `file` (CSV).

CSV columns (header required):
`sku,unit_cost_inr` **or** `shopify_variant_id,unit_cost_inr`

Behavior:
- Match rows within `orgId`
- Set `unitCostInr`, `costSource: "csv"`
- Requeue `shopify/recompute-scoreboard`
- Write `ActionEvent` kind `cost_csv_uploaded` with `inrActedOn: 0`
- Cap Free: 1 upload / hour / org; max 10k rows / file

### 7.7 Stripe (Pro)
- `POST /api/billing/checkout` → Stripe Checkout session
- `POST /api/webhooks/stripe` → update `OrgBilling` (HMAC)
- `POST /api/billing/portal` → customer portal

---

## 8. AuthZ

| Rule | Implementation |
|------|----------------|
| Clerk Organizations required for app use | Middleware: require `orgId` for `(app)` routes |
| Never cross-tenant | Helper `withOrg(filter)` merges `{ orgId }` |
| Webhooks | HMAC secret; resolve shop → `ShopConnection.orgId` |
| Client orgId header | Ignored; server auth only |
| Roles Phase 0 | Any org member can Act; org admin disconnects shop |

Extend `flow-pilot/middleware.ts`:
- Public: `/`, sign-in/up, `/api/webhooks/shopify`, `/api/webhooks/stripe`
- Remove Gmail webhook from public marketing path (leave route dead or 410)
- Protect all other `/api/*`

---

## 9. Act / Done instrumentation (PostHog)

| Event | When | Properties |
|-------|------|------------|
| `shop_connected` | OAuth success | `orgId`, `shopDomain` |
| `sync_completed` | Bootstrap/reconcile ok | `orgId`, `freshnessMinutes`, `inventoryCount` |
| `scoreboard_viewed` | GET scoreboard / Today mount | `orgId`, `recommendationsActive`, `lane` |
| `act_deeplink_clicked` | Action deeplink | `variantGid`, `action`, `inrAtRisk`, `abcClass`, `orgId` |
| `act_export_fired` | CSV/WhatsApp export | `variantGid`, `action`, `inrAtRisk`, `abcClass`, `channel`, `exportScope` |
| `act_snoozed` | Snooze | `variantGid`, `snoozeReason` |
| `cost_csv_uploaded` | Cost CSV | `rowCount`, `matchedCount` |
| `act_blocked_missing_cost` | Blocked Act | `orgId`, `inventoryId` |
| `pro_checkout_started` | Checkout | `orgId` |
| `pro_subscribed` | Stripe active | `orgId`, `plan`, `mrrInr` |
| `connect_to_act_within_7d` | First Act ≤7d after connect | `orgId`, `hoursToAct`, `inrActedOn` |

**North-star query:** `sum(inrActedOn)` where kind ∈ deeplink/export.  
**YC traction:** that sum + count(`pro_subscribed`) + rate(`connect_to_act_within_7d`).

---

## 10. Free vs Pro gates

| Capability | Free | Pro (₹5–10k/mo) |
|------------|------|-----------------|
| Connect 1 Shopify shop | Yes | Yes (multi-shop = Phase 1+) |
| `GET /api/scoreboard` | Yes — `rows.length ≤ 10`; **strip** `deeplinkUrl` / `exportPayload` | Uncapped (hard truncate 2k variants/org) + deeplink/export fields |
| SKU detail | Yes (no Act chrome) | Yes + Act |
| Cost CSV upload (`POST /api/costs/csv`) | **Yes (Free — trust, not upsell)** | Yes |
| Deep-link Act / export | **No** (fields omitted; `POST /api/actions` → 402/403) | Yes |
| `POST /api/actions` | 402/403 | Yes (writes `ActionEvent`) |
| B_WATCH lane | Hidden | Visible |
| Stripe billing | CTA upgrade | Active |

Enforcement: server-side on scoreboard field stripping + Pro entitlement — **never** UI-only; never silent empty on Pro routes (use 402/403).

---

## 11. Target folder structure (`flow-pilot/`)

```
flow-pilot/
├── app/
│   ├── (app)/
│   │   ├── today/page.tsx
│   │   ├── connect/page.tsx
│   │   ├── sku/[inventoryId]/page.tsx
│   │   ├── settings/page.tsx
│   │   └── layout.tsx
│   ├── (auth)/sign-in/[[...]]/page.tsx
│   ├── (auth)/sign-up/[[...]]/page.tsx
│   ├── api/
│   │   ├── scoreboard/route.ts
│   │   ├── actions/route.ts
│   │   ├── costs/csv/route.ts
│   │   ├── sync/status/route.ts
│   │   ├── shopify/install/route.ts
│   │   ├── shopify/callback/route.ts
│   │   ├── billing/checkout/route.ts
│   │   ├── billing/portal/route.ts
│   │   ├── webhooks/shopify/route.ts
│   │   ├── webhooks/stripe/route.ts
│   │   └── inngest/route.ts
│   ├── page.tsx                 # honest marketing
│   └── layout.tsx
├── components/
│   ├── scoreboard/
│   ├── sku/
│   ├── connect/
│   ├── ui/                      # shadcn keep
│   └── Sidebar.tsx              # replace Sidebar.jsx
├── lib/
│   ├── mongodb.ts               # keep pattern
│   ├── deadstock-utils.ts       # KEEP
│   ├── scoreboard/
│   │   ├── classify.ts
│   │   ├── rank.ts
│   │   ├── inr-at-risk.ts
│   │   └── reason.ts
│   ├── shopify/
│   │   ├── client.ts            # GraphQL 2026-07
│   │   ├── oauth.ts
│   │   ├── hmac.ts
│   │   └── deep-links.ts
│   ├── auth/org.ts
│   ├── crypto/secrets.ts
│   ├── billing/stripe.ts
│   ├── analytics/posthog.ts
│   └── inngest/
│       ├── client.ts
│       └── functions/
├── models/
│   ├── ShopConnection.ts
│   ├── Inventory.ts
│   ├── Order.ts
│   ├── ActionEvent.ts
│   ├── OrgBilling.ts
│   ├── SyncCursor.ts
│   └── WebhookReceipt.ts
├── graveyard/                   # move deferred modules here
│   ├── chatbot.ts
│   └── gmail/...
├── types/
├── middleware.ts
└── __tests__/
```

---

## 12. Migration plan (demo → Phase 0)

| Step | Action | DoD |
|------|--------|-----|
| M1 | Add `orgId` to new schemas; dual-write period optional | New models compile |
| M2 | Rename/archive demo collections `orders_demo`, `inventory_demo` OR drop if empty | No prod tenants yet assumed |
| M3 | Move `lib/chatbot.ts`, gmail routes under `graveyard/` or feature-flag off | Nav clean |
| M4 | Replace Inventory/Order mongoose schemas with §4 shapes | Indexes created |
| M5 | Landing copy rewrite | No Fortune-500 claims |
| M6 | Seed script: synthetic Shopify-like fixtures for Jest | Tests green |

**No automatic mapping** of email-order `Order.name/phone` demo docs into thin Shopify orders.

---

## 13. 8-week milestone plan + DoD

| Week | Focus | Definition of Done |
|------|-------|--------------------|
| **W1** | Tenancy + skeleton IA | Clerk org required; Sidebar Today/Connect/Settings; mongodb helper + empty models with indexes; graveyard chatbot/gmail routes |
| **W2** | Shopify OAuth + ShopConnection | Install/callback; encrypted token; scopes exactly Phase 0; webhook route HMAC verified (noop body) |
| **W3** | Sync + thin Order/Inventory | Bootstrap Inngest job fills inventory+orders; `GET /api/sync/status` freshness; Product AC: connect shop → data within 30m on test store |
| **W4** | Scoreboard compute | `abcClass`, lanes, `inrAtRisk` rules, reason lines; `GET /api/scoreboard`; trust gate `recommendationsActive` |
| **W5** | Act + costs | `POST /api/actions` (deeplink/export/snooze); `POST /api/costs/csv`; cost blocks Act; PostHog events incl `cost_csv_uploaded` |
| **W6** | Free/Pro + Stripe | Gates on limit/export; Checkout + webhook → `pro_subscribed`; settings portal |
| **W7** | Polish + AC | Freshness colors; Today UX Mon/Tue; connect→Act 7d property; load test Inngest; remove landing lies |
| **W8** | Hardening + pilot | Security L1–L7 checklist pass; 1–3 India D2C pilot shops; runbook; tag `v0.1.0-phase0` |

### Product AC (W3–W7) checklist
- [ ] W3: OAuth + webhook HMAC + bootstrap inventory/orders for test shop
- [ ] W4: Scoreboard shows A_PROTECT and C_KILL with reason lines; stale >360m disables recommendations
- [ ] W5: Missing cost blocks Act; CSV upload sets `costSource=csv` and unlocks ₹; snooze requires reason; no Done button
- [ ] W6: Free capped to **10** rows (no deeplink/export); Pro unlocks Act; Stripe `pro_subscribed` fires
- [ ] W7: PostHog north-star dashboard; freshness green/amber/red; deep-link opens correct Shopify Admin URL

---

## 14. Security baseline — Contract v2 (L1–L7)

> Labels **TODO** only where Round 3+ may tighten numbers; L1–L7 are **in force** for Phase 0.

### L1 — Tenant isolation
- Every Mongo query includes `orgId` from Clerk auth (or shop→org map for webhooks)
- Automated test: org A cannot read org B inventory/scoreboard/actions
- No shared demo `store_db` global reads in app routes

### L2 — Webhook authenticity & idempotency
- Shopify: HMAC-SHA256 (`X-Shopify-Hmac-Sha256`); reject bad sig
- Stripe: `stripe.webhooks.constructEvent`
- Idempotent webhook ids; replay safe
- Raw body for HMAC (Next.js route config)

### L3 — Secrets
- Shopify access tokens encrypted at rest (`accessTokenEnc`)
- Env-only: `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `TOKEN_ENCRYPTION_KEY`, `MONGO_URI`, `STRIPE_*`, `CLERK_*`, `INNGEST_*`, `POSTHOG_*`
- Never log tokens, Authorization headers, or webhook raw with PII dumps (**TODO R3:** structured redaction list)

### L4 — AuthN/AuthZ
- Clerk session on all product APIs
- Org membership required
- CSRF `state` on Shopify OAuth

### L5 — Rate limits
- Per-org rate limit on `/api/actions`, `/api/costs/csv`, `/api/scoreboard` (**TODO R3:** exact RPM table)
- Inngest concurrency caps per shop
- Shopify API throttle compliance

### L6 — Data minimization & PII
- Thin orders: **no** customer name/email/phone in Phase 0 OrderDoc
- Graveyard Gmail path not receiving prod traffic
- Export CSV contains SKU/ops fields only, not customer PII

### L7 — Audit & abuse
- All Acts → `ActionEvent` immutable insert
- Uninstall webhook clears token / marks uninstalled
- **TODO R3:** anomaly alerts on cross-org 403 spikes; retention policy for `action_events`

---

## 15. Testing requirements

| Layer | Requirements |
|-------|--------------|
| Unit | `inr-at-risk.ts` (never uses priceInr); classify/rank; HMAC verify; reason lines |
| Integration | Scoreboard with fixture org; cost CSV; actions snooze validation |
| AuthZ | Cross-tenant negative tests |
| Webhook | Invalid HMAC → 401; duplicate webhook id → 200 noop |
| Trust | `freshnessMinutes=361` ⇒ `recommendationsActive=false` |
| Gates | Free ≤10 rows, no Act fields; Pro uncapped + Act |
| CI | `npm test` + `tsc --noEmit` on PR |

Keep Jest (`__tests__/`); add `tests/scoreboard/`, `tests/shopify/hmac.test.ts`.

---

## 16. Environment variables

| Var | Required | Notes |
|-----|----------|-------|
| `MONGO_URI` | Y | Existing |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Y | |
| `CLERK_SECRET_KEY` | Y | |
| `SHOPIFY_API_KEY` | Y | |
| `SHOPIFY_API_SECRET` | Y | HMAC + OAuth |
| `SHOPIFY_SCOPES` | Y | `read_products,read_inventory,read_orders,read_locations` |
| `SHOPIFY_API_VERSION` | Y | `2026-07` |
| `TOKEN_ENCRYPTION_KEY` | Y | 32-byte |
| `INNGEST_EVENT_KEY` | Y | |
| `INNGEST_SIGNING_KEY` | Y | |
| `STRIPE_SECRET_KEY` | Y | |
| `STRIPE_WEBHOOK_SECRET` | Y | |
| `STRIPE_PRICE_PRO_INR` | Y | Price id |
| `NEXT_PUBLIC_POSTHOG_KEY` | Y | |
| `NEXT_PUBLIC_POSTHOG_HOST` | N | |
| `NEXT_PUBLIC_APP_URL` | Y | OAuth redirect base |
| `GEMINI_API_KEY` | N | Graveyard only |
| `GOOGLE_*` / Gmail | N | Graveyard only |

---

## 17. Out of scope / Phase 1+ backlog

| Item | Phase |
|------|-------|
| Shopify write-back (discounts, POs, inventory adjust) | Phase 1 |
| Multi-shop per org | Phase 1 |
| Multi-channel | Phase 2 |
| Chatbot / voice / sentiment / errors product | Icebox |
| Gmail order intake GTM | Icebox |
| AI-ops agent GTM | Icebox |
| Fake Done / auto-complete | Never |
| Absolute API hosts for first-party calls | Never |

---

## 18. Appendix — Round decision log (summary)

See **`FlowPoint-ROUNDS.md`** for narrative. Quick table:

| Round | Outcome |
|-------|---------|
| R0 | Repo dig: Next 15 + Clerk + Mongo `store_db`; deadstock-utils real; no orgId; no Shopify; chatbot/Gmail/Errors present; Fortune-500 landing fiction |
| R1 | Beachhead Shopify D2C India; Mon/Tue cash scoreboard; Act deep-link/export; cut chat/sentiment/errors; write-back = Phase 1; north-star ₹ acted on |
| R2 | CEO kill list; GraphQL `2026-07` + scopes; webhooks+HMAC+Inngest; schemas ShopConnection/Inventory/Order/ActionEvent; APIs scoreboard/actions/costs.csv; trust 360m; costSource rules; Free/Pro Stripe; PostHog+YC traction; Security L1–L7 |

---

*End of FlowPoint-BUILD_SPEC.md v1.0.0-r2*
