# CLAUDE.md — rovellite (RovelSub Point)

Nuxt 4 full-stack app. The `app/` side is the storefront; the `server/` side is a
Nitro API that sells Nigerian digital services (airtime, data, PayTV, electricity,
betting, education, transport) out of a prepaid NGN wallet.

Money flow in one line:
**PalmPay virtual account → webhook credits wallet → wallet debited atomically at
checkout → background task fulfills the order with CoralPay → refund only when
`fulfillment/reversal-policy.ts` allows it (CoralPay reports it failed, `06`, or nothing reached the vendor).**

---
## What you are not allowed to do!
→ do not open/use or view .env file secret keys

## 🧭 Layout

| Path | Role |
|---|---|
| `server/api/` | Nitro route handlers — thin: auth → validate → delegate → `apiResponse` |
| `server/utils/` | Service layer. All DB, vendor and crypto logic lives here |
| `server/middleware/` | Global middleware, runs alphabetically: `01.auth-refresh` → `02.csrf` → `admin-guard` |
| `server/plugins/` | `firebase-admin.ts` — initializes the Admin SDK once at Nitro boot |
| `server/tasks/` | Nitro tasks: `fulfill.ts` (order fulfillment), `reconcile-vendor-orders.ts`, `sync-coralpay-catalog.ts`, `sync-sochitel-catalog.ts` |
| `server/database/` | `schema.ts` (Drizzle, source of truth), `migrations/` (generated + custom SQL), `legacy/` (applied history) |
| `shared/` | Zod schemas + types imported by **both** client and server |
| `types/supabase-schema.ts` | Generated DB types (`pnpm db:types`). Never hand-edit |

Aliases in server code: `#server/...`, `#shared/...`, `~~/...` (project root).
All three appear in the codebase; `#server` / `#shared` are preferred for new code.

---

## 🔐 Authentication

Firebase Auth is the identity provider; Supabase `users` is the source of truth
for role and verification state. **There is no Supabase Auth** — the server always
talks to Supabase with the service-role key.

**Two accepted credentials, checked in this order by every protected route:**

```ts
const userId = await requireUserId(event) // auth-verifier.ts: session cookie, else Bearer token; throws 401
```

1. **Session cookie** — `__session`, httpOnly, `sameSite: lax`, 14-day sliding window.
   Minted by `createAndSetFirebaseSessionCookie()` on login/verify.
   `01.auth-refresh.ts` verifies it on every request (with revocation check), re-sets
   the cookie to slide the window, and attaches the decoded claims to
   `event.context.user`. On failure it clears the cookie and returns JSON only for
   `/api/*` paths so page requests can still render and redirect client-side.
2. **Bearer token** — `Authorization: Bearer <firebase idToken>`, verified by
   `verifyAuthToken()` in `server/utils/auth-verifier.ts`. Throws 401 on a bad header
   or an invalid token.

**Roles.** `user | admin`, stored in `users.role`, mirrored into Firebase custom
claims. `login.post.ts` re-syncs the claim whenever it drifts from the DB;
`admin/update-role.post.ts` updates the DB, sets the claim, and revokes refresh
tokens so the change takes effect immediately. `event.context.user.role` is typed via
`server/types/h3.d.ts`.

**Ownership rule.** Routes that accept a `userId` (wallet, transactions, BVN,
virtual-account) resolve it to the caller's own uid and return **403** unless the
requester is that user or an admin. Keep this pattern on any new user-scoped route.

---

## 🛡️ Request security

`02.csrf.ts` — origin check on `POST/PUT/PATCH/DELETE`. Expected host comes from
`NUXT_SITE_URL`, falling back to `x-forwarded-host` / `host`. Skipped for `/_nuxt`,
for `/api/webhook/*` (legitimately cross-origin, RSA-signed instead), and when there
is no `Origin` header (internal server-side `$fetch`). Mismatch → 403.

`admin-guard.ts` — every `/api/admin/*` path requires `event.context.user.role === 'admin'`.
Admin routes therefore carry no auth code of their own.

`nuxt-api-shield` (configured in `nuxt.config.ts`) — IP rate limiting, backed by the
`shield` storage (Redis when `REDIS_URL` is set, memory otherwise). Global 100/60s,
ban 300s; tighter per-route caps on login (5), signup (3), forgot-password (3),
BVN verify (3), checkout (20), virtual-account/* (20), PalmPay webhook (50),
user/avatar (10), user/change-password (5), user/delete-account (3),
customer-enquiry (10), admin/coral-pay/process-payment (5), admin/coral-pay/payment-lookup (20),
admin/virtual-account/query-one (20), admin/reconcile-orders (5), `admin/orders/*` (10).

Webhook signatures: PalmPay uses RSA-SHA1 over an MD5 digest of sorted params
(`utils/palmpay/sign.ts`); `utils/crypto.ts` holds an HMAC-SHA256 verifier with
`timingSafeEqual` for providers that sign with a shared secret.

---

## 📐 Response & error contract

Every route returns the envelope from `server/utils/api-response.ts` — never a bare object:

```ts
apiResponse.success(data, message) // { success: true, data, message, timestamp }
apiResponse.error(message, statusCode, code)// { success: false, message, statusCode, error, timestamp }
apiResponse.validationError(errors) // adds errors[]: { field, message, code }
```

Catch blocks delegate to `handleUtilityError(error, fallbackMessage)`, which maps
ZodError → 400 with per-field detail, Postgres `23505` → 409, Firebase
`auth/email-already-exists` → 409, H3 `createError` → its own status, everything
else → 500.

Note the two co-existing styles: most routes **return** the error envelope, while
`cart/*` re-throws H3 errors (`if (isError(error)) throw error`) so the real status
code reaches the client. Follow whichever the neighbouring file uses.

---

## 🗃️ Database

Supabase Postgres, accessed via `createAdminSupabaseClient()` (service role, no
session persistence). All queries go through the Supabase client and RPCs;
nothing imports the Drizzle client in `utils/drizzle.ts`.

**Schema changes — Drizzle owns the schema history. Never edit the DB in the
Supabase console.** `server/database/schema.ts` is the source of truth for tables;
migrations live in `server/database/migrations/` (Drizzle journal).
`0000_baseline.sql` is a schema dump of the live DB (incl. RPCs). The old
hand-written `0001`–`0005` (already applied via the console) are kept in
`server/database/legacy/` for history only.

1. Edit `schema.ts` (tables, columns, indexes, enums) → `pnpm db:generate`, review the SQL.
   For functions/RPCs/backfills: `pnpm db:new-sql --name=<name>` and write the SQL.
2. `pnpm db:migrate:local` (Postgres.app, `rovellite_dev`; `pnpm db:local:reset` rebuilds it).
3. `pnpm db:sync` — migrate `DATABASE_URL` (staging) + regenerate `types/supabase-schema.ts`.
4. Commit schema + migration + types together. Prod: `DATABASE_URL=<prod> pnpm db:migrate`.

Rules: never edit a migration once it is applied anywhere (fix forward with a new
one); never `drizzle-kit push` to a shared DB; `DATABASE_URL` must be the direct/session
connection (5432), not the pooler. `pnpm db:baseline` runs once per pre-existing DB to
record the baseline as applied.

- History is in `drizzle.rovel_sub_point_migration` (set in `drizzle.config.ts` and
  `mark-baseline.ts`; staging's default `drizzle.__drizzle_migrations` holds an
  unrelated 2025 row — leave it).
- The local `.env` `DATABASE_URL` is the **shared staging** DB: `db:migrate`/`db:sync`
  change staging immediately. Only `db:migrate:local` / `db:local:reset` are local.
- Order: additive change (new table/column/function) → migrate first, then ship code.
  Removal (drop column/policy/function) → ship code that stops using it, then migrate.
- Every new table gets `.enableRLS()` and no public policies — the server uses the
  service role; the browser never queries Supabase directly.
- Functions are server-only: `0007` revokes EXECUTE from `PUBLIC`/`anon`/`authenticated` (and
  by default for new functions) and grants `service_role`. Never grant a function to `anon`.
- Regex in `sql\`...\`` (e.g. CHECK constraints): double the backslashes (`\\d`),
  or the template literal silently drops them.
- Full guide: `docs/database-workflow.md` (local only; `docs/` is gitignored).

**Tables:** `users` (was `profiles`), `wallets`, `virtual_accounts`, `bvn_verifications`,
`transactions`, `billers`, `subscription_plans`, `carts`, `cart_items`, `orders`,
`referrals`, `cashback_rules`, `usd_ngn_rates`.

**Enums:** `order_status` (`PENDING_FULFILLMENT | COMPLETED | FAILED`),
`order_financial_status` (`DEBITED | REFUNDED | REVIEW_REQUIRED`, column
`orders.financial_status`: what happened to the money, independent of fulfillment —
`FAILED` alone does not mean refunded),
`service_provider` (`CORALPAY | SOCHITEL`), `user_role`, `user_status`,
`bvn_verification_status`.

**RPCs — all money movement is a single atomic Postgres function:**

| RPC | Called from | Does |
|---|---|---|
| `sync_profile_with_wallet` | signup | creates profile + wallet together |
| `process_subscription_debit` | checkout, subscribe | debits wallet, creates one PENDING order |
| `process_cart_checkout` | checkout (cart path) | debits once for N items, creates N orders |
| `reverse_subscription_debit` | `rollbackOrder()`, only after `decideReversal()` allows | locks the order; refuses REFUNDED and anything but PENDING_FULFILLMENT or FAILED + REVIEW_REQUIRED; requires `p_amount` = order amount; credits, logs `refund_<orderId>` CREDIT txn, sets FAILED + REFUNDED |
| `credit_wallet_with_transaction` | PalmPay webhook | credits wallet + writes transaction row |
| `credit_order_cashback` | `applyVendResult()` after COMPLETED, daily reconcile job | locks the order; credits cashback once (`cashback_<orderId>` CREDIT txn) and records it in `orders.cashback_amount` |
| `claim_bvn_check` | `withBvnClaim()` | reserves a BVN check for 2 minutes (`bvn_verifications.claimed_until`); moves no money |
| `get_wallet_totals` | `GET /api/wallet` | read-only: `total_credited` (deposits only), `total_cashback` and `total_spent` (debits minus refunds); all `null` if it fails |

Never reimplement a debit/credit in TypeScript — call the RPC.

`transactions.status` only says the wallet moved. `GET /api/transaction` shows a purchase with
its order's status instead (`transaction/order-status.ts`): pending, success or failed.

---

## 🛒 Checkout

`POST /api/checkout` is the unified entry point and accepts **either** shape:

- **Subscription** — `subscriptionPlanId` (uuid) + `targetIdentifier` + `idempotencyKey` (uuid), optional `amount` (≥ 50 NGN for variable-price plans).
- **Cart** — `cartItems[]` + `totalAmount` + `idempotencyKey`.

`POST /api/checkout/subscribe` is the older single-plan route (the storefront still
calls it); it goes through the same `debitRovelsubUserWallet()` service. Prefer
`/api/checkout` for new work.

**Pricing rule — `utils/checkout-pricing.ts`, never bypass it.** The amount charged
is resolved from the database by `resolveCheckoutAmount()` inside the wallet service,
**before** the debit RPC:

- **Fixed-price plan** → `plan.price`. A client `amount` is optional, but if sent it
  must equal the price to the kobo, or the request is a 400. Never silently corrected.
- **Variable-price plan** (price 0 / `metadata.coralpay.isVariableAmount`) → the
  client `amount`, required, ≥ `MIN_VARIABLE_AMOUNT` (50 NGN), rounded to kobo.

That one `validated_amount` is passed as `p_amount` and used for the wallet debit,
order, transaction row, CoralPay request and response. Money is compared in integer
kobo (`toKobo`). The RPC charges `p_amount` when given, so a client amount must never
reach it unvalidated.

**Recipient rule — `utils/checkout-recipient.ts`.** `resolveCheckoutTarget()` runs
next to the pricing rule, before the RPC. Plans whose biller is `category = 'telco'`
(airtime/data on MTN/Airtel/Glo/9mobile) need a Nigerian mobile number in any
common format, normalised to local `0803xxxxxxx` (`normalizeNgMobile` in
`shared/validations/phone.ts`, which also holds signup's `+234` cleanup); anything
else is a 400 and nothing is charged. Other plans (ISP account ids, meters,
smartcards) pass through trimmed. The normalised value is stored on the order,
returned as `validated_target`, and is what the routes fulfil to.

**Network prefix hint — soft, never blocks.** Numbers are ported between networks
and keep their prefix, so a prefix that belongs to another telco than the plan's
biller (`billers.slug` MTN/AIRTEL/GLO/9MOBILE) is only a hint:
`checkoutNetworkWarning()` returns it as `networkWarning` (single plan) /
`networkWarnings[]` (cart) in the checkout response and logs
`checkout.network_prefix_mismatch` (prefix only, no full number). The prefix table
and `networkPrefixMismatch()` live in `shared/validations/phone.ts` so the
frontend shows the same warning **before** submit; unlisted prefixes give no hint.

Both paths:

1. Validate with Zod (`.refine()` enforces the either/or and the conditional requirements).
2. Authenticate (session or Bearer).
3. `loadCheckoutPlans()` → 404 unknown plan / 400 inactive plan; `resolveCheckoutAmount()`
   per plan. Cart path: every item is re-priced, `totalAmount` must equal the
   server total, every `productId` must be a UUID.
4. Debit via RPC with the validated amount. If the RPC records a different amount the
   order is flagged (`error_message`) and **not fulfilled** (`AMOUNT_MISMATCH` /
   cart `held: true`).
5. Dispatch `fulfillOrder()` in the background — `event.waitUntil()` when the runtime
   provides it (Vercel), otherwise a detached promise with a `.catch`.
6. Return **202 Accepted** with the order id(s). Clients poll `GET /api/orders/:id`
   (`status` + `financialStatus`). A completed electricity order also carries
   `fulfillmentToken` and `meterDetails` (`units`, `unitsType`, `kct1`, `kct2`; null for other
   services), read from `vendor_response` by `coralpay/meter-details.ts`, and any completed order
   carries `customerMessage` (CoralPay's receipt text; may hold an exam PIN). When present, the
   customer enters `kct1`, then `kct2`, then the main token. Never return `vendor_response` or `error_message`: buyers get `customerOrderMessage()`.

**Vendor check before charging — `utils/checkout-vendor-check.ts`.** `assertVendorAccepts()`
runs in the wallet service after the pricing, recipient and duplicate rules and right
before the RPC, for CoralPay plans, one call at a time. A replayed key skips it.

- **Price:** an uncached package enquiry (`getLivePackage()`) must equal the amount.
  Changed → 409, and the new price is saved on the plan so a refresh shows it. Not listed → 409.
- **₦0 tickets:** a `transport` plan with no price whose biller skips validation is a ticket
  with a missing fare, not "enter any amount" → 409.
- **Customer:** `customerLookup()` unless `billers.skip_validation` (shares the 10-minute
  cache with `/api/customer-enquiry`). Not found → 400.
- CoralPay can't answer (timeout, `05`, `96`) → 503. Every refusal says "Nothing was charged".

**Idempotency.** The client key is a UUID; the cart path derives a per-item key as
`${idempotencyKey}-${index}-${productId}`. Pricing is validated before the RPC, so a
replay can't bypass it. A replayed key returns the existing order with
`alreadyProcessed: true` and skips fulfillment — but only if it matches the original
(user, plan, target, amount); otherwise **409 `IDEMPOTENCY_CONFLICT`**. Nothing
rewrites an existing order's amount.

**Duplicate-purchase guard.** A *new* key for the same user + plan + target while an
order from the last 10 minutes (`DUPLICATE_PENDING_WINDOW_MINUTES`) is still
`PENDING_FULFILLMENT` is a **409 `DUPLICATE_PENDING_ORDER`** — a fresh-key retry
during an unknown vendor outcome could otherwise pay twice. The client sends
`confirmDuplicate: true` for a deliberate repeat purchase. The API checks first for
a quick answer; the debit RPCs repeat it under the wallet lock (`p_duplicate_window_minutes`), so two
simultaneous requests can't both pass. Carts have the same guard; lines of one cart don't block each other.

**Pricing lookup failures.** A failed plan-pricing query is logged
(`checkout.plan_pricing_query_failed`) with the original error. Network, timeout and
connection errors return **503 "Nothing was charged; please try again"**; other
failures return 500.

`POST /api/cart/validate` prices a plan with the same `resolveCheckoutAmount()` rule (cached 20 min, `expiresAt`
always computed fresh so a cached entry can't hand back a stale expiry).

---

## 📦 Fulfillment — `server/tasks/fulfill.ts`

Not a stub. Real CoralPay dispatch with ISO 8583 handling. Business and vendor
logic are split:

- `server/tasks/fulfill.ts` — orchestrator: orders, refunds. Provider-agnostic.
- `server/utils/fulfillment/` — `types.ts` (the `VendorAdapter` / `VendResult`
  contract), `providers.ts` (adapters + `VENDOR_ADAPTERS` registry; the CoralPay
  adapter reads the plan's package and the user's contact), `reversal-policy.ts`
  (**the only place that decides whether a debit may be refunded**), `order-state.ts`
  (`applyVendResult`, refund, hold for review, vendor hooks), `reconcile.ts`
  (pending-order requery), `admin-refund.ts` (admin review list + refund request).
- `server/utils/coralpay/response-classifier.ts` — what a CoralPay reply means
  (SUCCESS / FAILURE / PENDING / REVIEW_REQUIRED); never decides refunds.
- `server/utils/coralpay/vend.ts` — CoralPay vend flow: dispatch, requery, outcome.
  Knows nothing about orders; reports every exchange through `VendHooks`.

```
fulfillOrder(supabase, payload)                       ← tasks/fulfill.ts
  ├─ guard: order already COMPLETED/FAILED → return
  ├─ VENDOR_ADAPTERS[serviceProvider].vend(...)        ← fulfillment/providers.ts
  │    CORALPAY: read metadata.coralpay.packageSlug (else packageId) + users row
  │      (phone_number required; full_name / email optional — omitted when empty)
  │      └─ vendCoralPay()                             ← coralpay/vend.ts
  │           ├─ hooks.onRequest → vendor_request; POST /transactions/process-payment
  │           │    └─ CoralPayOutcomeUnknownError (timeout / network / HTTP) → requery
  │           └─ classifyCoralPayResponse(response, paymentReference):
  │                00 + CONFIRMED + error false (+ same ref) → SUCCESS
  │                06 + FAILED, or 06 without vendStatus
  │                as the answer to process-payment         → FAILED
  │                09/68, 96, 05                            → PENDING: requery payment-lookup at 10s, 20s, 40s, 80s
  │                25, unknown, conflicting, 00 without
  │                CONFIRMED, ref mismatch                  → also requeried (a lookup moves no money)
  │                requeries exhausted                      → REVIEW_REQUIRED if CoralPay's last reply
  │                                                           was one, else PENDING (transport errors = PENDING)
  │    SOCHITEL: gift cards and eSIMs, same contract (see "Gift cards and eSIMs" below)
  ├─ SUCCESS → COMPLETED + vendor_tx_id + fulfillment_token (a failed write is flagged, never refunded)
  ├─ PENDING → flagged for reconciliation
  ├─ FAILED → decideReversal() → rollbackOrder() → FAILED + REFUNDED
  │    (refund RPC failed → FAILED + REVIEW_REQUIRED, refundable by an admin)
  ├─ REVIEW_REQUIRED → stays PENDING_FULFILLMENT + REVIEW_REQUIRED (reconciliation skips it)
  └─ a throw before dispatch → decideReversal({ dispatched: false }) → rollbackOrder() → RPC
```

**The rule that must not be broken:** when the vendor outcome is not definitely
known, the order is **left as PENDING_FULFILLMENT** with `error_message =
'Vendor outcome unknown; awaiting reconciliation'`. Never auto-reverse it — the
vendor may still settle and the user would be paid twice. That covers polling
exhausted and any failure after `process-payment` was dispatched
(`CoralPayOutcomeUnknownError`). Only errors before dispatch (bad payload, missing
credentials) reach rollback. A new vendor adapter must keep this rule: throw only
before dispatch, otherwise return a `VendResult`.

**Reversal policy — `fulfillment/reversal-policy.ts`, the single authority.**
CoralPay support confirmed in writing (Dec 2026) that `06` is a failed transaction and
should be refunded, so `REVERSIBLE_VENDOR_OUTCOMES` is `['FAILED']`. This replaces VAS
API v1.9.3 p.20 for `06` only: **00, 09, 68, 25 and 96 are never refunded.** A sandbox
`96` became `00 CONFIRMED` 15 seconds later, so refunding it would pay twice. For `25`
CoralPay wants the payment reference before any refund. Fulfillment, reconciliation and
the admin refund all call `decideReversal()` — never decide from response codes elsewhere.

**One dispatch per order.** `hooks.onRequest` saves `vendor_request` only on a pending order that has none, and
throws otherwise, so nothing is sent without it. `OrderNotClaimableError` (already sent or settled) means skip:
never refund on it. Any other failure there is before dispatch and is refunded.

Every vendor interaction (payment reply, each lookup, or the transport error) is
recorded in `orders.vendor_response`: the last one at the top level (`stage`, `attempt`,
`responseCode`, `error`; the success payload once COMPLETED) and all of them, oldest
first, in its `replies` array (`fulfillment/vendor-replies.ts`, max 50, first always
kept). Replies are only written while the order is PENDING_FULFILLMENT, so a late one
can't overwrite a completed order's token.

Classification reads `error`, `paymentReference`, the vend code
(`responseData.statusCode`, else `responseCode`) and `vendStatus` together; `paid`
and `narration` are ignored. CoralPay refuses a payment outright with `06` and no
`vendStatus`; that counts as failed only on process-payment, never on a lookup. `96` and
`05` (also returned for valid credentials on parallel calls) say nothing about the vend:
PENDING. `25`, unknown codes and disagreeing fields are REVIEW_REQUIRED.
`00` without `CONFIRMED`, or a reply echoing a different `paymentReference`, is never
a success. A timeout / network / HTTP error without a CoralPay body is no reply:
PENDING, never evidence that CoralPay has no record.

**Reconciliation** — `tasks/reconcile-vendor-orders.ts` →
`fulfillment/reconcile.ts`: requeries (payment-lookup only, never a new vend)
each `PENDING_FULFILLMENT` + `DEBITED` order that was dispatched (`vendor_request`
set) and untouched for 10 min (`RECHECK_INTERVAL_MINUTES`, CoralPay's advice), oldest first, and applies the result through
`fulfillment/order-state.ts` (shared with `fulfill.ts` and the admin refund).
Each order is claimed first by bumping `updated_at`, so overlapping runs ask only once. It also refunds orders
charged but never sent (no `vendor_request`, no `error_message`, same 10 min): `closeUnsentOrder()` first makes sending impossible. Orders held for review (`REVIEW_REQUIRED`)
are not requeried again — they wait for an admin. Summary: `checked / completed / refunded /
failedForReview / review / stillPending / errors`. Runs
daily at 02:30 (Vercel Hobby allows only daily crons) and on demand via
`POST /api/admin/reconcile-orders`. Inspect one order with
`GET /api/admin/coral-pay/payment-lookup?paymentReference=ref_{orderId}`.
Both tasks use `utils/task-lock.ts` `runExclusive()` so runs never overlap.

**Customer recheck** — `fulfillment/recheck.ts`. `GET /api/transaction` and
`GET /api/orders/:id` start the same requery in the background for that user's own due
orders (max 3, one customer at a time), so a stuck order settles when they open the app
instead of waiting for the daily job. The response is not delayed; the next request shows
the result.

**Daily jobs on Vercel** — Nitro's `scheduledTasks` never fire there (no long-running
server), so `vercel.json` crons call `GET /api/cron/sync-catalog` (02:00 UTC) and
`GET /api/cron/reconcile-orders` (02:30 UTC). `utils/cron.ts` checks `Authorization:
Bearer <CRON_SECRET>` (unset secret → always 401) and answers 500 when a run fails or
ends with errors, so it shows in Vercel's logs. Crons run on production deployments
only. Keep the two schedules in `vercel.json` and `nuxt.config.ts` the same.

**Admin review and refund** — `fulfillment/admin-refund.ts`.
`GET /api/admin/orders/review` lists orders needing an admin: `PENDING_FULFILLMENT`
older than 60 min (`STALE_PENDING_MIN_AGE_MINUTES`) plus every order held for review
(`financial_status = REVIEW_REQUIRED`, including FAILED ones), with `paymentReference`,
`status`, `financialStatus`, the last vendor answer, all `vendorReplies` and `escalate` (no
vendor request payload — it holds contact details). `escalate` means send `paymentReference`
to CoralPay: `NO_VENDOR_RECORD` (`25`) or `PENDING_OVER_24H`. `POST /api/admin/orders/:id/refund` `{ reason }` asks
`decideReversal()`: never dispatched → refunded (`NOT_DISPATCHED`); FAILED + review →
refunded (`VENDOR_FAILED`); otherwise one final requery (never a vend) is recorded
on the order first, and `06` is refunded. Every denial is a 409 with a stable code and the vendor evidence:
`VENDOR_CONFIRMED_DELIVERY` (order COMPLETED), `REFUND_NOT_SAFE` (still pending /
requery failed), `REVERSAL_POLICY_UNCONFIRMED` (25 / unknown / conflicting).
No override flag exists. Admin uid, basis and reason go to `error_message` and the
refund transaction (`refund_<orderId>`, UNIQUE) via `reverse_subscription_debit`.

**Gift cards and eSIMs (Sochitel)** — `utils/sochitel/`. REST API from https://clientportal.sochitel.com/apidoc.html
(not the older v5 JSON API). `client.ts` signs every request (RSA-SHA256 over path, host, date, nonce,
digest); `catalog.ts` works out products and prices; `storefront.ts` groups them for the pages;
`response-classifier.ts` and `vend.ts` mirror CoralPay's.

- **Not sold until configured:** all `SOCHITEL_*` settings (the rate is optional) and
  `VOUCHER_ENCRYPTION_KEY`. No staging fallback, and a rate is never assumed.
- **Pages:** `GET /api/gift-cards` (brands by section), `GET /api/gift-cards/:brand` (countries → cards),
  `GET /api/esims` (countries → plans). Buy through `/api/checkout` with `planId` and the buyer's own
  Nigerian mobile number as `targetIdentifier` (Sochitel requires a recipient).
- **Brands:** only those in `GIFT_CARD_BRANDS`, keyed by Sochitel's brand id. Add one there, then sync.
- **Dollar rate:** `exchange-rate.ts`. The nightly sync takes Frankfurter's rate and saves it in `usd_ngn_rates`
  only if Currency API is within 3% and it moved at most 10%; otherwise the last good rate stays and the sync
  reports an error. After 3 days without a confirmed rate nothing from Sochitel is listed or sold.
  `SOCHITEL_USD_NGN_RATE` overrides it (also how to accept a real move of more than 10%).
- **Price:** USD cost × rate × (1 + `SOCHITEL_MARGIN_PERCENT`), rounded up to a naira.
  A card that takes any amount is listed at up to 8 round values, so every plan has a fixed price.
- **Before charging:** still sold, price still right (else 409 and the new price is saved), and our
  Sochitel balance covers the checkout (else 503).
- **Buying:** `POST /transaction`, reference `RS` + order id in base 36, then lookups only. It is sent again
  only after 108 (recipient has a purchase in progress) or 109 (congestion): nothing was bought then.
  Errors their docs mark "no transaction created" and final failures → refunded. No reply, 9, 46, 104 →
  PENDING. Success without a code, no record (18), and statuses the docs leave open
  (1, 14, 15, 27, 41, 48, 50, 59, 71) → REVIEW_REQUIRED.
- **Real replies differ from the docs:** the text is in `pin.instructions`, not the top-level field. An
  eSIM's `pin.number` is only "See instructions"; `esim-details.ts` reads the LPA code from the text and
  draws the QR code (Sochitel sends no image).
- **Codes are cash:** `fulfillment_token` holds them encrypted (`utils/voucher-code.ts`, bound to the
  order id). `pin` and `instructions` never reach `vendor_response` or logs. `GET /api/orders/:id`
  returns `giftCard` or `esim` to the buyer only. `GET /api/transaction` rows carry `order_id` to open it.
- **Catalogue:** `tasks/sync-sochitel-catalog.ts`, daily 02:15 UTC (`/api/cron/sync-sochitel`) or
  `POST /api/admin/sync-sochitel`; run it after changing the rate or margin. No cashback rule = none.

**Cashback** — `fulfillment/cashback.ts`, rates in the `cashback_rules` table (per
`billers.slug` in lower case, optionally one plan; no rule = none). Paid only for COMPLETED +
DEBITED orders: rate × order amount, rounded down to the kobo, capped. `orders.cashback_amount`:
`null` not worked out yet, `0` none due, else the amount credited. A failure never affects the
order; the daily reconcile job retries every `null`. Change a rate with a new migration. Ten listed
providers missing from the sandbox (Husk Power, MTN Postpaid, …) have rates under likely slugs;
`pnpm db:check` lists providers on sale without a rate, so run it after the first production sync. Plans
return the offer as `cashback`, orders return `cashbackAmount`. "Trips Local" (`domestic_trips`)
has no rule until its rate is confirmed. Frontend contract: `FRONTEND_GUIDE.md`.

---

## 🔌 Third-party integrations

**CoralPay** (`utils/coralpay-service.ts`) — the only place raw CoralPay HTTP is
constructed. Basic auth from `CORALPAY_USERNAME`/`CORALPAY_PASSWORD`, base URL is
chosen by `CORALPAY_ENV`: unset/`sandbox` → `CORALPAY_SANDBOX_BASE_URL`, `production` →
`CORALPAY_BASE_URL` (never falls back to sandbox; a missing URL is a 500 before dispatch).
A CoralPay HTTP error that carries its normal envelope (e.g. 404 + `25` on payment-lookup)
is returned as the response, not thrown. Lookup path follows the doc: `/transactions/payment-lookup/?…`.
Other vendor errors surface as 502
("temporarily unavailable"). Billers, packages and customer lookups are cached;
`processPayment` and `paymentLookup` never are — each call is financial, and they run one at a
time per server instance because CoralPay answers 05 to parallel calls.

**PalmPay** (`utils/palmpay/client.ts`) — signed RSA-SHA1 requests with an
`Idempotency-Key`, 10s timeout, 3 retries with exponential backoff + jitter. 4xx is a
hard failure (no retry); 5xx, timeouts and network errors retry. On timeout
exhaustion it throws **504 with the idempotency key in the message** because the
remote state is genuinely unknown — verify via the query endpoint rather than
assuming failure. Structured JSON logs only; never logs bodies, signatures or keys.
The same client serves EaseID BVN verification via a `baseUrl` override.

**Virtual accounts / deposits.** `POST /api/virtual-account/create` (BVN required),
`GET /api/virtual-account/:userId` (refreshes status from PalmPay on read),
`POST /api/virtual-account/update` (status change, authenticated). The raw PalmPay
lookup by account number is admin-only at `POST /api/admin/virtual-account/query-one`.
`POST /api/webhook/palmpay` verifies the RSA signature, validates the payload,
then `processVirtualAccountCredit()`: resolve VA → check wallet is active →
**dedupe on PalmPay's `orderNo`** (stored as `transactions.reference`; the payer's own
`reference` can repeat) → `credit_wallet_with_transaction` RPC. `orderAmount` is **kobo**;
only `orderStatus` 1 is credited. Success is HTTP 200 with the plain text `success`;
anything else makes PalmPay retry, so errors are sent with their real HTTP status.
Without a reachable webhook (localhost, shared test merchant), `PALMPAY_DEPOSIT_POLLING=on`
makes `GET /api/wallet` call `checkDeposits()`: PalmPay's order list, at most every 10s per
user, credited through the same schema and service. Testing only; production uses the webhook.

**BVN** (`utils/bvn/verify.ts`) — BVN is SHA-256 hashed before storage; the raw value
is never persisted. Both BVN routes run inside `withBvnClaim()` (`utils/bvn/claim.ts`, RPC `claim_bvn_check`): one
check at a time per user and per BVN, max 2 attempts, and a BVN already linked to another account is a 409. Max 2 user attempts, but `service_error` (including insufficient
merchant balance and any `OPEN_GW_*` gateway error) does **not** consume an attempt.
`BVN_PRECHECK=off` lets `virtual-account/create` run without a verified BVN (PalmPay's
check is down): the BVN goes straight to PalmPay, `AC100007` consumes an attempt, a BVN
already linked to another user's account is a 409, and the record stays `pending`, never
`verified`. The dashboard calls the create route directly.

---

## ⚡ Caching — `utils/redis-cache.ts`

Nitro Unstorage on the `redis` mountpoint; Redis when `REDIS_URL` is set, in-memory
otherwise, so nothing breaks locally. `getOrSet(key, fetcher, ttl)` never caches a
thrown fetcher, and both read and write failures degrade to a direct fetch rather
than erroring. Each entry carries its own expiry, because the in-memory driver ignores TTLs. After changing
plans or prices call `invalidateCatalogCache()`.

TTLs: biller groups & billers 6h, packages 1h, subscription plans 15m, customer
lookup 10m, cart validation 20m. Keys are built only through `cacheKeys.*`.

---

## 🗂️ Catalog

`tasks/sync-coralpay-catalog.ts` pulls six CoralPay biller groups (electricity,
PayTV, airtime & data, betting & lottery, transport & toll, education) into the
local `billers` and `subscription_plans` tables. Each package is classified into a
`ProductType` (`airtime | data | electricity | solar | paytv | betting | education |
transport`, plus `giftcard | esim` from Sochitel) by `utils/catalog-taxonomy.ts` (unit-tested in `catalog-taxonomy.test.ts`);
that list must match the `subscription_plans.product_type` CHECK constraint.
CoralPay has no solar group: solar providers arrive inside `ELECTRIC_DISCOS` and
`resolveBillerCategory()` moves any biller with "solar" in its slug or name, or listed
in `SOLAR_VENDOR_SLUGS` (Lumos, Green Light Planet, …), to `solar` (biller `category`
and plan `product_type`); ids are unchanged. Solar mini-grids stay in electricity. Scheduled nightly at **02:00** via `nitro.scheduledTasks`, and triggerable by
an admin at `POST /api/admin/sync-catalog`.

How the sync behaves (keep these properties when changing it):

- **Fresh data** — it clears the `coralpay:biller-group` / `coralpay:packages` cache
  first, so it never writes stale vendor prices.
- **One run at a time** — an in-process flag plus a best-effort storage lock
  (`lock:sync-coralpay-catalog`, 15 min); an overlapping run returns `skipped`.
- **Batched** — one upsert per biller, de-duplicated by plan id.
- **Delisting** — after a complete, non-empty write it deactivates that biller's plans
  CoralPay no longer lists. A fetch error, empty list or any write/classification
  error skips this, so an outage can never wipe the catalog.
- **Identity safety** — a biller lookup error (e.g. two matching rows) skips the
  biller; it never mints a new id. Vendor slugs must match `SAFE_SLUG_PATTERN`
  before they are used in a PostgREST filter.
- **Classification** — a fixed-price telco package with "recharge"/"topup" is airtime
  only when it has no data marker (`1GB`, "data", "bundle"); the sync logs every
  fixed-price package it classifies as airtime by keyword.

Plan and biller IDs are **deterministic UUID v5** (`utils/uuid-utils.ts`) derived from
`coralpay:package:{billerSlug}:{packageSlug}`, so re-running the sync is idempotent
and existing cart items and orders keep pointing at the same rows. A package with
`amount === 0` is flagged `isVariableAmount` — the user supplies the price.

Serving routes are DB-first (`/api/billers`, `/api/subscription-plans?biller=`), all
going through `transformPlan()` in `utils/plan-helpers.ts`, which deliberately
**omits `metadata`** so internal vendor config never reaches the client. `/api/billers` leaves
out providers with nothing to buy, and transport tickets without a fare (`isUnpricedTicket()`)
are not listed. Both only
serve active rows (there is no public `is_active` parameter). `biller` must match
`SAFE_SLUG_PATTERN` (slug or UUID) or the request is a 400; an unknown `category`
returns `[]` and is never cached, so query values can't create unbounded cache keys.

Logos are attached server-side from `utils/biller-logos.ts`.

`POST /api/customer-enquiry` is the DB-first customer lookup: it loads the plan from
`subscription_plans`, rejects an inactive biller (400, no vendor call), honours
`billers.skip_validation`, and calls CoralPay `customerLookup`. Authenticated and
limited to 10/min. Successful lookups are cached 10m keyed by biller + product +
customer; vendor error responses are never cached. Logs carry the plan id and
response code only — never the customer payload (PII).

The old per-category routes (`/api/airtime`, `/api/data`, …) and the CoralPay
biller/package/enquiry proxies were **retired** (PR #10), and `/api/coral-pay/` no
longer exists. The two vendor transaction routes now live under `/api/admin/coral-pay/`
(see Account & admin routes). Customers poll `GET /api/orders/:id`.

---

## 👤 Account & admin routes

- `user/avatar` (POST/DELETE) — upload/remove via Cloudinary (`utils/cloudinary.ts`, `utils/avatar.ts`).
- `user/change-password`, `user/delete-account` — Firebase Admin + `users` update.
- `admin/users`, `admin/transactions` — paginated listings (`utils/pagination.ts`);
  guarded by `admin-guard.ts`, no auth code in the handler.
- `admin/coral-pay/process-payment` — direct CoralPay dispatch for manual
  reconciliation. **No wallet debit, no order row** — never use it for customer
  purchases. Rate-limited 5/min; every call emits structured audit logs
  (`admin.coralpay.process_payment.request|result|error`, admin uid + reference, no PII).
- `admin/coral-pay/payment-lookup` — CoralPay lookup by `paymentReference` (`ref_{orderId}`)
  or `transactionId`, for reconciling PENDING_FULFILLMENT orders. 20/min, audit-logged.
- `admin/virtual-account/query-one` — raw PalmPay lookup of any account number. 20/min, audit-logged.
- `admin/orders/review` (GET, `?olderThanMinutes=&limit=`) and
  `admin/orders/:id/refund` (POST `{ reason }`) — see "Admin review and refund". 10/min, audit-logged.
- `admin/reconcile-orders` — runs the reconcile task now; returns the summary
  (checked / completed / refunded / failedForReview / review / stillPending / errors). 5/min, audit-logged.
- `utils/invite-code.ts` — `generateInviteCode(fullName)`, called by `auth/signup`.
- `virtual-account/update` follows the ownership rule (looks up `virtual_accounts.user_id`, 403 unless owner/admin).
- `utils/cart-service.ts` — cart persistence used by `cart/*`.

---

## 🧪 Working on this codebase

```bash
pnpm dev            # Nuxt dev server
pnpm lint           # eslint (antfu config, stylistic on)
pnpm typecheck      # vue-tsc
pnpm test           # node:test — taxonomy, checkout pricing, CoralPay service, fulfillment (server/tests/); also run in CI
pnpm db:types       # regenerate types/supabase-schema.ts from the linked project (formatted)
pnpm db:generate    # schema.ts change → new SQL migration in server/database/migrations/
pnpm db:new-sql --name=x  # empty migration for RPCs / functions / backfills
pnpm db:migrate:local        # apply pending migrations to local Postgres.app (rovellite_dev)
pnpm db:local:reset          # rebuild rovellite_dev from scratch
pnpm db:check       # read-only: over-credited deposits, publicly callable functions, wallets that differ from their ledger (DATABASE_URL)
pnpm db:sync        # migrate staging (DATABASE_URL) + db:types
```

When adding a server route:

1. Put the Zod schema in `shared/validations/` if the client validates the same shape;
   otherwise co-locate it at the top of the handler.
2. Authenticate with `requireUserId(event)`; add the 403 ownership check
   if the route takes a `userId`.
3. Delegate real work to `server/utils/` — handlers stay thin.
4. Return `apiResponse.*`; catch into `handleUtilityError`.
5. Touching money? Write or extend a Postgres RPC. Never sequence reads and writes
   in TypeScript to move a balance.
6. Add a rate-limit entry in `nuxtApiShield.routes` for anything sensitive or costly.

Debugging: Supabase logs for RPC failures; `orders.status` + `vendor_request` /
`vendor_response` / `error_message` for fulfillment; PalmPay client logs are
structured JSON keyed by `idempotencyKey`.

---

## 🔑 Environment

Server-only: `SUPABASE_SERVICE_ROLE_KEY`, `FIREBASE_SERVICE_ACCOUNT_JSON` (parsed at
config load), `CORALPAY_USERNAME`, `CORALPAY_PASSWORD`, `PALMPAY_APP_ID`,
`PALMPAY_BASE_URL`, `PALMPAY_PRIVATE_KEY`, `PALMPAY_PUBLIC_KEY`, `EASEID_BASE_URL`,
`PAYSTACK_SECRET_KEY`, `NUXT_SITE_URL` (CSRF), `CLOUDINARY_CLOUD_NAME`,
`CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` (avatars), optional `REDIS_URL`,
`CRON_SECRET` (required on Vercel for the daily jobs), gift cards and eSIMs: `SOCHITEL_BASE_URL`, `SOCHITEL_USER_ID`,
`SOCHITEL_PRIVATE_KEY_BASE64`, `SOCHITEL_MARGIN_PERCENT`, optional `SOCHITEL_USD_NGN_RATE`, `VOUCHER_ENCRYPTION_KEY`
(never change it once any are sold: saved codes become unreadable),
`CORALPAY_SANDBOX_BASE_URL`, optional `CORALPAY_ENV` (`sandbox` default | `production`) and
`CORALPAY_BASE_URL` (the prod URL, required when `CORALPAY_ENV=production`),
`DATABASE_URL` (Drizzle migrations; direct/session connection).

Public: the `FIREBASE_*` web config, `SUPABASE_URL`, `SUPABASE_KEY` (anon).

`NUXT_SITE_URL` must be set in production — without it CSRF falls back to trusting
proxy headers. For ngrok tunnelling, point it at the tunnel URL.

---

## 🧱 Nuxt 4 conventions

**Directories.** `app/` frontend (components, pages, layouts, composables, stores) ·
`server/` Nitro · `shared/` Zod schemas, constants and types used by both sides.

**Shared schemas (DRY).** One schema in `shared/`, used by the client via
`schema.safeParse()` and re-validated on the server via
`readValidatedBody(event, schema.parse)` / `getValidatedQuery`. Single source of truth.

**Data fetching.** Components and composables use SSR-friendly `useFetch` /
`useAsyncData` with unique keys and runtime transforms. Raw `$fetch` is for
client-only action handlers (form submits, button triggers) and server-to-server calls.

**Type safety.** Zero `any` in new code — infer from Zod with `z.infer<typeof schema>`.
HTTP failures go through `createError()` with strict status codes.
