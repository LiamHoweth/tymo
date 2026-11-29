# Payment architecture

How money moves through Tymo, which system owns which fact, and why.
Read this first; the other payment docs link back here.

> **Status (2026-11-28).** Checked against the code on
> `payments-stripe-connect` after integration. The automated suite passed
> (458 tests), and the fake-mode flows were checked in a browser. Nothing
> has been run against real Stripe yet: statements about Stripe's own
> behavior (fees, disputes, event delivery) come from Stripe's docs and are
> marked where they still need a sandbox check.

## In one paragraph

Each facility has its **own Stripe account**, connected to Tymo's Stripe
platform account (Stripe Connect). Every payment is a **direct charge** on
the facility's account: the facility is the seller (merchant of record),
its name is on the customer's card statement, and it pays Stripe's
processing fees itself. Tymo takes a small **application fee** out of each
payment. Bookings hold the card when the renter asks and charge it only
when staff approve. Memberships are Stripe subscriptions on the facility's
account. Stripe is the source of truth; Tymo keeps a **ledger copy** in
Postgres for the staff dashboard, search, CSV export and tenant-scoped
access.

## Money flow

```mermaid
flowchart LR
  C["Customer card"] -->|"$60.00 charge"| FA["Facility's Stripe account<br/>(merchant of record)"]
  FA -->|"Stripe processing fee<br/>paid by the facility"| S["Stripe"]
  FA -->|"Application fee"| TP["Tymo platform balance"]
  FA -->|"Payouts on the facility's schedule"| FB["Facility bank account"]
  TP -->|"Payouts"| TB["Tymo bank account<br/>(needs live activation)"]
```

### Worked example: a $60.00 booking

Assumptions: Tymo fee 2% (200 basis points, no fixed part), Stripe's
standard US online card price of 2.9% + 30¢. The Stripe fee is the
facility's own price with Stripe; it can differ (international cards,
negotiated pricing). Tymo's dashboard shows the **actual** Stripe fee once
Stripe reports it and an **estimate** (`estimatedStripeFeeCents`, 2.9% +
30¢) until then.

| Step | Customer | Facility balance | Tymo | Stripe |
| --- | --- | --- | --- | --- |
| Renter sends the request (card **held**, not charged) | $60.00 held on card | $0.00 | $0.00 | $0.00 |
| Staff approve (hold **captured**) | −$60.00 | +$60.00 | | |
| Application fee: 6000 × 200 / 10,000 = 120¢ | | −$1.20 | +$1.20 | |
| Stripe fee: 2.9% × $60 + $0.30 = $2.04 | | −$2.04 | | +$2.04 |
| **Result** | **paid $60.00** | **net $56.76** | **$1.20** | **$2.04** |

Fee math is integer cents, rounded half up (`packages/platform/src/payments/fees.ts`).

### Refund and failure cases for the same booking

| Case | What happens | Customer | Facility | Tymo |
| --- | --- | --- | --- | --- |
| Declined, expired, or renter leaves checkout before approval | Hold released (PaymentIntent canceled). No charge. No Tymo fee. Stripe's standard pricing has no fee for a released hold (verify against the facility's Stripe pricing). | $0 | $0 | $0 |
| Card fails at approval (hold lapsed or voided) | Booking becomes `payment_failed`, slot reopens, renter asked to book again. No retry. | $0 | $0 | $0 |
| Full refund ($60) after approval | Refund comes out of the facility balance. `refund_application_fee=true` returns Tymo's $1.20 to the facility. Stripe keeps its $2.04 under standard pricing (verify against the facility's Stripe pricing). | +$60.00 back | $56.76 − $60.00 + $1.20 = **−$2.04** | $0.00 |
| Partial refund ($20, owner only) | Tymo's fee returns in proportion: 120 × 2000 / 6000 = 40¢. | +$20.00 back | $56.76 − $20.00 + $0.40 = **$37.16** | $0.80 |
| Dispute (chargeback) for $60 | Stripe takes the disputed amount and Stripe's dispute fee from the facility balance. Tymo's application fee is **not** returned automatically (verified Stripe behavior). If the facility balance goes negative and can't be recovered, **Stripe** carries the loss, not Tymo. | Card issuer decides | −$60.00 − dispute fee (money back if the facility wins) | keeps $1.20 |

Stripe computes the proportional fee refund itself; Tymo's
`applicationFeeRefundCents` gives the same number for display and can be
one cent off Stripe's rounding in rare cases. The ledger stores what
Stripe reports.

### Where Tymo's fee rate comes from

| Payment | How the fee is charged | Rate |
| --- | --- | --- |
| Booking (one-time) | `application_fee_amount` on the PaymentIntent | Percent + optional fixed part, capped at the amount |
| Membership (recurring) | `application_fee_percent` on the subscription | Percent only (the fixed part is not applied) |

Percent: `tenants.platform_fee_bps` for that facility, else the
`TYMO_FEE_BPS` variable, else 200 (2%) in development and **0 in
production** until someone sets it on purpose. Fixed part:
`tenants.platform_fee_fixed_cents` (default 0). Rates above 2,000 bps (20%)
or invalid values are treated as 0. See [BUSINESS_DECISIONS.md](BUSINESS_DECISIONS.md).

Code: bookings use `platformFeeCents(price, resolveFeeBps(tenant.platformFeeBps, TYMO_FEE_BPS), tenant.platformFeeFixedCents)`
(`packages/company/src/public.ts`); memberships use
`applicationFeePercent(resolveFeeBps(...))` (`packages/company/src/memberships.ts`)
and omit the fee entirely when it is 0. Before this work bookings used
`TYMO_FEE_BPS` only, with a 2% default everywhere.

## Connect architecture

```mermaid
flowchart TB
  subgraph Customers
    R["Renter<br/>books a field"]
    M["Member<br/>joins a plan"]
  end
  subgraph Tymo["Tymo (Stripe platform account)"]
    CW["company-web<br/>booking pages, Payment Element,<br/>membership join"]
    CS["company-services<br/>staff app, Connect onboarding,<br/>finance dashboard"]
    TS["tymo-services<br/>webhook, minute sweep,<br/>hourly reconciliation"]
    DB[("Postgres<br/>tenant data + ledger copy")]
  end
  subgraph Stripe
    A1["Connected account:<br/>Redbud Soccer Complex<br/>Accounts v2, full Dashboard"]
    A2["Connected account:<br/>another facility"]
    PB["Tymo platform balance"]
  end
  R -->|"card entered in Stripe's<br/>Payment Element"| A1
  M -->|"Stripe-hosted Checkout<br/>and Billing Portal"| A1
  CW -->|"API calls with<br/>Stripe-Account header"| A1
  CS -->|"onboarding links,<br/>refunds, sync"| A1
  A1 -->|"application fees"| PB
  A2 -->|"application fees"| PB
  A1 -->|"events on connected accounts"| TS
  A2 -->|"events on connected accounts"| TS
  CW --> DB
  CS --> DB
  TS --> DB
```

How a connected account is created (`packages/platform/src/payments/stripe.ts`,
`createConnectedAccount`), on the owner's first **Connect payouts** tap:

| Setting | Value | Meaning |
| --- | --- | --- |
| API | Accounts v2 (`stripe.v2.core.accounts.create`) | Current Stripe account model |
| `dashboard` | `full` | The facility gets its own full Stripe Dashboard (refunds, disputes, payouts, Billing settings) |
| `defaults.responsibilities.fees_collector` | `stripe` | Stripe bills its processing fees to the facility directly |
| `defaults.responsibilities.losses_collector` | `stripe` | Stripe, not Tymo, carries negative-balance losses |
| `configuration.merchant.capabilities.card_payments` | requested | Card payments (and card wallets) |
| `metadata.tenant_id` | facility id | Links the account back to the tenant |
| Idempotency key | `connect-account-<tenant>` | A double tap never creates two accounts |

Country and default currency come from `tenants.country` and
`tenants.currency` (they were hard-coded to `us` / `usd` before this
work). Onboarding uses Stripe-hosted v2 account links
(`collection_options.fields = eventually_due`). Connect status
(`charges_enabled`, `payouts_enabled`, requirements due, disabled reason)
reaches Tymo through the `account.updated` webhook, the onboarding return
page (`refreshConnectStatus` in `connect.ts`), and reconciliation.

**Trade-off of `losses_collector: stripe`:** Tymo carries no
negative-balance risk, but Tymo also cannot pause a facility's payouts or
debit its account. Stripe handles risk reviews with the facility directly.

## Charge-type decision record

**Decision:** direct charges on the facility's connected account.
**Date:** v1 spec, reconfirmed for this work. **Status:** accepted.

| | Direct charges (chosen) | Destination charges | Separate charges and transfers |
| --- | --- | --- | --- |
| Where the charge lives | Facility's account | Tymo's platform account, then transferred | Tymo's platform account, transferred later, possibly split |
| Merchant of record, name on statement | Facility | Tymo (unless `on_behalf_of`) | Tymo |
| Who pays Stripe's processing fee | Facility (`fees_collector: stripe`) | Tymo, recovered through pricing | Tymo |
| Refunds come from | Facility balance; Tymo's fee returns in proportion | Tymo balance; Tymo reverses the transfer | Tymo balance; Tymo reverses transfers |
| Disputes | Facility responds in its own Dashboard; debited from its balance | Tymo is debited and responds | Tymo is debited and responds |
| Negative balances | Stripe (`losses_collector: stripe`) | Tymo | Tymo |
| Customer and card records | Per facility | On Tymo's account | On Tymo's account |
| Fits Tymo because | Facility is the business renting time; owns its customers, refunds and disputes; Tymo stays out of the money flow except its fee | Better for a marketplace that sells under its own brand | Needed only to split one payment between several sellers |

**Implications we accept:**

1. Tymo's revenue is only the application fee; Tymo cannot refund from
   its own balance.
2. Each facility's Stripe pricing applies to its payments.
3. Card details and Stripe customers are per facility; a renter who uses
   two facilities enters a card twice.
4. Tymo cannot hold or claw back a facility's money. Fraud and loss
   management sit with Stripe and the facility.
5. The browser must initialize Stripe.js with the connected account
   (`preparePayment` returns `stripeAccountId` with the client secret).

## Booking payment lifecycle

```mermaid
sequenceDiagram
  autonumber
  actor Renter
  participant Web as company-web
  participant Engine as Booking engine (packages/company)
  participant Stripe as Facility's Stripe account
  participant TS as tymo-services webhook
  actor Staff
  Renter->>Web: Pick field and time, enter details
  Web->>Engine: preparePayment
  Engine->>Stripe: Create PaymentIntent, capture_method manual,<br/>application_fee_amount (key hold-<booking>)
  Stripe-->>Web: client secret
  Renter->>Stripe: Enter card in Payment Element (3-D Secure if asked)
  Renter->>Web: Send request
  Web->>Engine: submitRequest
  Engine->>Stripe: Read PaymentIntent
  Stripe-->>Engine: requires_capture, card, capture_before
  Engine->>Engine: Booking requested, slot held,<br/>approval deadline set, ledger row "Held"
  Stripe-->>TS: payment_intent.amount_capturable_updated (ledger refresh)
  alt Staff approve before the deadline
    Staff->>Engine: Approve (5-second undo in the app)
    Engine->>Stripe: Capture (key capture-<booking>)
    Stripe-->>Engine: succeeded
    Engine->>Engine: Booking approved, ledger "Paid"
    Stripe-->>TS: payment_intent.succeeded, charge.updated (fees)
  else Staff decline, request expires, or renter cancels
    Engine->>Stripe: Cancel PaymentIntent (key cancel-<booking>)
    Engine->>Engine: Slot reopens, ledger "Released"
  else Capture fails (hold lapsed)
    Engine->>Engine: payment_failed, slot reopens, renter told "Not booked"
  end
  opt Later cancellation with refund
    Staff->>Engine: Cancel booking (staff: full refund; owner: full, partial or none)
    Engine->>Stripe: Refund, refund_application_fee true<br/>(key refund-<booking>-facility)
    Stripe-->>TS: refund.created / charge.refunded
  end
```

**Approval deadline** = earliest of: request + 48 h, start − 2 h, Stripe
`capture_before` − 1 h, request + 96 h (all per facility, see
[ARCHITECTURE.md](../ARCHITECTURE.md)). At the deadline the sweep expires
the request and releases the hold.

**Wallets and 3-D Secure.** The Payment Element shows Apple Pay and
Google Pay once the company website domain is registered on that
facility's connected account. `refreshConnectStatus` registers the
`COMPANY_WEB_URL` domain (Stripe payment method domains) once charges are
enabled, records it in `tenants.stripe_wallet_domain_at`, and retries on
the next refresh if Stripe reports a wallet as not yet active. A failure
there never breaks onboarding.
Holds are card-only (`allowed_payment_method_types: ["card"]`); wallets
are card payments. 3-D Secure runs inside the Payment Element; Tymo only
sends the request once the PaymentIntent reports `requires_capture`.

## Membership lifecycle

Plans live in `membership_plans`. The Stripe Product and Price are created
on the facility's account the first time someone joins
(`ensurePlanPrice`; keys `plan-product-<plan>` and a per-price-version
`plan-price-…` key). A price change creates a new Price; existing members
keep theirs.

Joining: the member fills in name, email and phone and ticks the
recurring-charge consent. Tymo creates a `pending` membership and a
Stripe-hosted Checkout Session in subscription mode on the facility's
account with `application_fee_percent` (key
`membership-checkout-<membership>`). After paying, Stripe sends the member
back to `/book/<slug>/memberships/m/<token>`.

**A membership becomes active only from verified provider state**: a
webhook, or a server-side read of the Checkout Session when the member
lands back on their page. The browser redirect alone never activates it.
Until then the page says "Confirming payment" and re-checks.

```mermaid
stateDiagram-v2
  [*] --> pending: Member starts checkout
  pending --> expired: Checkout expires or is abandoned (24 h)
  pending --> active: Checkout completed and paid
  pending --> incomplete: First payment needs action or failed
  incomplete --> active: Payment completed
  incomplete --> incomplete_expired: Not completed in time
  active --> past_due: Renewal payment failed
  past_due --> active: Smart Retry or new card succeeds
  past_due --> canceled: Retries exhausted (facility setting)
  past_due --> unpaid: Retries exhausted (facility setting)
  active --> active: Cancel at period end set / resumed
  active --> canceled: Period ends after cancel-at-period-end, or owner cancels now
  canceled --> [*]
  expired --> [*]
  incomplete_expired --> [*]
```

| Status | Member page says | Staff list says |
| --- | --- | --- |
| `pending` | Confirming payment | Waiting for payment |
| `incomplete` | Waiting for payment | Waiting for payment |
| `expired`, `incomplete_expired` | Checkout expired | Checkout expired |
| `active`, `trialing` | Active (or "Cancels Dec 31" when set to end) | Active / Cancels Dec 31 |
| `past_due`, `unpaid` | Payment failed, update your card | Payment failed |
| `canceled` | Cancelled | Cancelled |

`trialing` and `paused` exist in the enum because Stripe can report them;
Tymo does not create trials or pauses. Labels come from
`packages/company/src/memberships.ts`. Pending checkouts older than 24
hours are expired by the sweep.

**Billing behavior.**

| Need | Where it happens |
| --- | --- |
| Update card, see invoices and receipts, cancel at period end | Stripe-hosted Billing Portal; Tymo creates one configuration per connected account (`tenants.stripe_portal_configuration_id`) |
| Failed renewal retries and dunning emails | Stripe Smart Retries, configured by the facility in its own Dashboard |
| Receipt emails | The facility's Stripe email settings |
| Owner actions in the staff app (member page) | **Cancel at end of period**, **Cancel now** (no automatic refund), **Keep membership** (undo a pending cancel). Plans are created, edited and archived on the Members page |
| Cancellation timing | Subscriptions use `billing_mode: flexible`; a pending cancellation may show as `cancel_at`, which Tymo treats like cancel at period end. Cancel now uses `prorate: false` (no refund, no final invoice) |
| Portal features | Update card, invoice history, cancel at period end. Plan switching and customer detail edits are off |
| Demo renewals | Fake mode only: a "Demo only" panel on the owner's member page simulates a paid or a failed renewal |

## Webhook processing

One endpoint: `<TYMO_SERVICES_URL>/api/stripe/webhook` in `tymo-services`,
registered in Stripe as **events on connected accounts**.

```mermaid
flowchart TD
  A["Stripe POSTs an event"] --> B{"Body over 1 MB?"}
  B -->|yes| X1["413, not processed"]
  B -->|no| C{"Signature valid for any<br/>secret in STRIPE_WEBHOOK_SECRET?"}
  C -->|no| X2["400, logged"]
  C -->|yes| D{"Event type in<br/>STRIPE_WEBHOOK_EVENTS?"}
  D -->|no| I["Normalized as ignored"]
  D -->|yes| E["Re-fetch the latest object from Stripe<br/>on event.account"]
  E --> F["Normalize to a PaymentEvent"]
  I --> G
  F --> G["BEGIN transaction"]
  G --> H{"Claim event id in stripe_events<br/>(processed_at still empty?)"}
  H -->|"already processed"| Y["COMMIT, 200 duplicate"]
  H -->|claimed| J["Find tenant by event.account"]
  J -->|"unknown account"| Z["COMMIT, 200 ignored"]
  J -->|found| K["Apply: ledger or memberships<br/>(skip older snapshots,<br/>never regress a final state)"]
  K -->|ok| L["COMMIT, 200"]
  K -->|error| M["ROLLBACK, 500"]
  E -->|"Stripe unreachable"| M
  M --> N["Stripe retries with backoff<br/>(the claim rolled back too)"]
  N --> A
```

| Guarantee | How |
| --- | --- |
| Only Stripe can call it | Signature checked over the raw body with Stripe's library; comma-separated secrets allow rotation (`packages/platform/src/payments/webhook-verify.ts`, `env.stripeWebhookSecrets`) |
| Exactly once per event | `stripe_events` row claimed in the same transaction as the change (`packages/platform/src/payments/sync.ts`) |
| Failure is safe | Any error rolls back the claim, returns 500, and Stripe retries |
| Out of order is safe | Each row stores `stripe_synced_at` of the snapshot it holds; older snapshots are skipped (`isNewerSnapshot`); statuses never regress and amounts only grow (`ledger.ts`) |
| Right facility | Tenant found from `event.account` via `tenants.stripe_account_id`; unknown accounts are recorded and ignored |
| Only Tymo payments | PaymentIntents without Tymo booking metadata, or invoices that aren't for a Tymo membership, are ignored. A facility's other Stripe sales never enter Tymo |

Details from the route (`apps/tymo-services/src/app/api/stripe/webhook/route.ts`)
and adapter (`packages/platform/src/payments/stripe-events.ts`):

- Responses: 503 when no signing secret is set, 413 over 1 MB (checked
  before the signature), 400 bad signature, 200 applied or duplicate, 500
  on failure (Stripe redelivers).
- Signatures older than 5 minutes are rejected (replay window).
- The adapter never trusts the embedded object: it re-reads the latest
  version on the event's connected account and stamps the snapshot with
  the time of that read. If Stripe says the object no longer exists, it
  maps the embedded copy with the event's creation time, so it can't
  overwrite a fresher snapshot.
- Log lines carry event type, id and account only, with secrets redacted.
  Never the payload or customer details.
- The subscribed list is `STRIPE_WEBHOOK_EVENTS` (47 events); see
  [STRIPE_SETUP.md](STRIPE_SETUP.md#5-webhook-endpoint).

Stripe facts this relies on (checked against Stripe's docs for API
`2026-11-18.endive`, stripe-node 23.2.0): the v1 `account.updated` event
still fires for Accounts v2 accounts at a Connect endpoint (v2 "thin"
events go to the platform scope and are not used yet); a subscription's
id on an invoice is `invoice.parent.subscription_details.subscription`;
invoice payments are listed under `invoice.payments`; subscription
periods are on the subscription items.

## Database synchronization

```mermaid
flowchart LR
  subgraph Writers
    E["Booking engine<br/>immediately, known values<br/>(hold, capture, cancel, refund)"]
    W["Webhooks<br/>authoritative Stripe snapshots"]
    R["Reconciliation<br/>hourly sweep + owner's<br/>Sync with Stripe"]
  end
  S[("Stripe<br/>source of truth")]
  L[("Ledger<br/>payment_transactions<br/>payment_refunds<br/>payment_disputes<br/>payouts<br/>memberships")]
  E -->|"same transaction as the booking change"| L
  S -->|events| W
  W -->|applyPaymentEvents| L
  S -->|"list recent payments and payouts"| R
  R -->|"PaymentEvents through the same applier"| L
```

1. **Engine writes first.** When the booking engine moves money it writes
   the ledger row inside its own transaction with the values it knows.
   These writes don't set `stripe_synced_at`.
2. **Webhooks correct it.** Each webhook carries a fresh Stripe snapshot
   (fees, net, receipt URL, refunds made in Stripe's Dashboard, disputes).
3. **Reconciliation catches misses.** `reconcileTenant`
   (`packages/platform/src/payments/reconcile.ts`) re-reads one facility's
   last 30 days of payments (up to 100) and its 50 most recent payouts,
   and applies them through the same snapshot-guarded appliers, so it
   can't double count. It writes no `stripe_events` rows (these are reads,
   not events) and returns plain-words discrepancies ("Held in Tymo, Paid
   in Stripe"). The minute sweep (`runSweep` in
   `packages/company/src/jobs.ts`) runs it at most once an hour per
   facility; owners can run it with **Sync with Stripe** (limited to once
   a minute per facility). Fake mode has nothing to reconcile.

Lock order (engine and webhooks): booking row first, then ledger row,
then refund rows. This prevents deadlocks between a staff action and a
webhook for the same payment.

## Data model

New in migration `0001_payments` (additive). Full definitions:
`packages/db/src/schema.ts`.

| Table | One row per | Key columns | RLS |
| --- | --- | --- | --- |
| `payment_transactions` | Tymo-created PaymentIntent (booking hold or membership invoice) | `kind`, `booking_id` / `membership_id`, `status` (ledger_status), `amount_cents`, `amount_captured_cents`, `amount_refunded_cents`, `application_fee_cents`, `application_fee_refunded_cents`, `stripe_fee_cents`, `net_cents`, card brand/last 4, `stripe_payment_intent_id` (unique), `stripe_synced_at` | Yes |
| `payment_refunds` | Stripe refund | `transaction_id`, `stripe_refund_id` (unique), amount, status, `initiated_by_user_id` (null when made in Stripe) | Yes |
| `payment_disputes` | Stripe dispute | `stripe_dispute_id` (unique), amount, reason, status, `evidence_due_by` | Yes |
| `payouts` | Stripe payout to the facility's bank | `stripe_payout_id` (unique), amount, status, `arrival_date`, failure | Yes |
| `membership_plans` | Plan a facility sells | name, `price_cents`, currency, interval, `stripe_product_id`, `stripe_price_id`, `active` | Yes |
| `memberships` | Member's subscription | `plan_id`, `customer_id`, `status` (membership_status), `public_token`, price snapshot, Stripe checkout/customer/subscription ids, period start/end, `cancel_at_period_end`, `stripe_synced_at` | Yes |
| `rate_limit_buckets` | Rate-limit window per key | `key`, `window_start`, `count` | No (no tenant; system only) |
| `stripe_events` (+3 columns) | Stripe event id | `event_created_at`, `livemode`, `object_id` | No (filtered in code) |
| `tenants` (+10 columns) | Facility | `currency`, `country`, `platform_fee_bps`, `platform_fee_fixed_cents`, `stripe_payouts_enabled`, `stripe_requirements_due`, `stripe_disabled_reason`, `stripe_account_synced_at`, `stripe_portal_configuration_id`, `stripe_wallet_domain_at` | No (filtered in code) |

Existing booking columns still hold the booking's own view of payment:
`bookings.payment_status`, `payment_intent_id`, `application_fee_cents`,
`amount_captured_cents`, `amount_refunded_cents`, `capture_before`.

RLS is applied automatically: `packages/db/drizzle/custom/0001_occupancy_roles_rls.sql`
runs on every migration and enables forced RLS on every table with a
`tenant_id` column, so the new tables are covered without new SQL.

## Module map

| Path | Owns |
| --- | --- |
| `packages/platform/src/payments/types.ts` | `PaymentProvider` contract and normalized shapes (`PaymentEvent`, `PaymentDetails`, ...) |
| `packages/platform/src/payments/index.ts` | `getPaymentProvider`: Stripe or fake; in production it refuses fake payments that weren't chosen on purpose (`PaymentsNotConfiguredError`, rule in `fakePaymentsBlockedReason` in `packages/shared/src/env.ts`) |
| `packages/platform/src/payments/stripe.ts` | Stripe provider: holds, capture, cancel, refund, Connect, wallet domains, ledger reads, and Billing (prices, Checkout, subscriptions, portal) |
| `packages/platform/src/payments/stripe-map.ts` | Pure mappers from Stripe objects to normalized shapes |
| `packages/platform/src/payments/stripe-events.ts` | `STRIPE_WEBHOOK_EVENTS` and event normalization (re-fetch) |
| `packages/platform/src/payments/reconcile.ts` | `reconcileTenant`: re-read recent payments and payouts |
| `packages/platform/src/payments/stripe-client.ts` | Pinned API version `2026-11-18.endive`; refuses live keys unless `TYMO_ALLOW_LIVE_PAYMENTS=1` |
| `packages/platform/src/payments/fake.ts`, `fake-billing.ts`, `fake-state.ts` | Fake provider for local dev, tests and the public demo |
| `packages/platform/src/payments/sync.ts` | `applyPaymentEvents`: claim event, find tenant, dispatch |
| `packages/platform/src/payments/sync-ledger.ts`, `ledger.ts` | Ledger appliers and merge rules |
| `packages/platform/src/payments/sync-billing.ts` | Membership appliers |
| `packages/platform/src/payments/webhook-verify.ts`, `webhook.ts` | Signature check, event processing |
| `packages/platform/src/payments/connect.ts` | Onboarding link and status refresh |
| `packages/platform/src/payments/fees.ts` | Fee math |
| `packages/platform/src/auth/permissions.ts` | Financial permission matrix |
| `packages/platform/src/security/rate-limit.ts` | DB-backed rate limiting |
| `packages/platform/scripts/stripe-smoke.ts` | Test-mode smoke script (`npm run stripe:smoke`) |
| `packages/company/src/public.ts`, `staff.ts`, `internal.ts` | Booking engine: hold, submit, approve, decline, cancel and refund |
| `packages/company/src/finance.ts` | Staff finance API: summary, transactions, refunds, export, payouts, disputes, Connect status, sync |
| `packages/company/src/memberships.ts` | Plans, memberships, public join and member page, fake checkout, sweep |
| `packages/shared/src/payments.ts`, `money.ts` | Finance DTOs; currency minor units, formatting, minimums |
| `apps/tymo-services/src/app/api/stripe/webhook/route.ts` | Webhook endpoint |
| `apps/company-services/src/app/api/stripe/connect/*` | Owner onboarding start and return |
| `apps/company-services/src/app/staff/(app)/payments/` | Owner dashboard, `transactions/` (+ `[id]`), `payouts/`, `export/` (CSV route), refund and sync actions |
| `apps/company-services/src/app/staff/(app)/memberships/` | Members tab: member list and plan management; `[id]` member detail (cancel, keep, demo renewal) |
| `packages/company/src/admin.ts` | Tymo admin console API (read-only, all facilities). Booking pages show the Tymo fee; per-facility fee totals (last 30 days, all time) are computed here but not shown on a page yet |
| `apps/company-web/src/app/book/[slug]/memberships/` | Plans, `join/[planId]` form, `m/[token]` member page |
| `apps/company-web/src/app/pay/fake/[sessionId]/` | Fake hosted checkout (404 in Stripe mode) |
