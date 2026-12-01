# Payment testing

How payments are tested: the automated suite, the Stripe test-mode smoke
script, Stripe CLI recipes, and a repeatable team test session on the
Railway demo (fake mode) and a staging deployment (Stripe test mode).

> **Status (2026-11-28, branch `payments-stripe-connect`).**
>
> - **Automated:** `npx vitest run` passed: 36 files, 458 tests.
>   `npm test -w @tymo/tymo-web` passed (64). `npm run typecheck` and
>   `npm run lint` passed. Production builds of company web, company
>   services and tymo-services compiled.
> - **Browser, fake mode:** the lead ran the membership, refund,
>   dashboard and permission checks marked "Pass (browser, fake mode)"
>   on local dev after a fresh `npm run db:reset`.
> - **Staging Stripe (2026-11-30, `tymo-backend-api`):** Stripe test mode
>   is enabled on staging `tymo-services`. The Connect webhook processed
>   signed test events. The smoke run and Part B results are below.

## Automated tests

All tests run with Vitest. Database tests use in-memory PGlite with every
migration applied (`createTestDbHandle`), so they need no Postgres server
and no Stripe account. Stripe adapter tests use a mocked Stripe client;
they never call Stripe.

### Run them

```bash
npm ci
npm test                         # everything (CI runs this on every pull request)
npx vitest run packages/platform # one package
npx vitest run -t "refund"       # tests whose name matches
npx vitest list packages/company/tests/finance.test.ts   # show test names without running
npm run typecheck && npm run lint
```

CI (`.github/workflows/verify.yml`) runs `npm ci`, typecheck, lint,
`npm test`, the marketing site tests and every production build on each
pull request.

### Scenario inventory

Status key: **Pass (automated, file)** = covered by a test in that file
and the suite passed. **Pass (browser, fake mode)** = checked by hand on
local dev. **Not run on staging** = still needs a test against
Stripe's sandbox. **Gap** = nothing covers it yet.

Paths below are shortened after first use: `booking-flow`, `isolation`,
`finance`, `ledger`, `memberships`, `membership-sync`, `payments-*` live in
`packages/company/tests/`; `stripe`, `stripe-map`, `stripe-events`,
`stripe-client`, `fees`, `webhook` in `packages/platform/src/payments/`;
`route.test.ts` is `apps/tymo-services/src/app/api/stripe/webhook/route.test.ts`.

| # | Scenario | Covered by (file → test) | Status |
| --- | --- | --- | --- |
| 1 | Successful payment: hold, approve, capture once for the exact amount | `packages/company/tests/booking-flow.test.ts` → "6: approving twice captures once, for the exact amount"; `payments-engine.test.ts` → "request: an authorized row with fee, card, currency and customer", "approve: succeeded with the captured amount"; `packages/platform/src/payments/stripe.test.ts` → createHold and capture tests | Pass (automated, booking-flow, payments-engine, stripe) |
| 2 | Declined card keeps checkout open; retry works | `booking-flow.test.ts` → "9: a declined card keeps the checkout open and a retry works"; `stripe.test.ts` → "reports the decline message from last_payment_error"; `apps/company-web/src/components/booking/card-errors.test.ts` → "never echoes a bank's raw decline text"; `memberships.test.ts` → "a declined card keeps the membership unpaid with a message" | Pass (automated, booking-flow, stripe, card-errors, memberships); Pass (browser, fake mode) for the membership checkout |
| 3 | Authentication required (3-D Secure) | `stripe.test.ts` → "maps every PaymentIntent status"; `memberships.test.ts` → "an authentication card needs action first, then completes when authenticated"; `card-errors.test.ts` → "explains a failed or abandoned 3-D Secure check" | Pass (automated, stripe, memberships, card-errors); Pass (browser, fake mode). Real 3-D Secure dialog: not run on staging. The smoke test confirmed the authentication requirement. |
| 4 | Subscription creation (pending → active only from verified state) | `memberships.test.ts` → "creates a pending membership and a hosted checkout on the facility's account", "a good card makes an active membership with a period and a ledger row carrying Tymo's fee", "returning with a session that isn't complete stays Confirming payment", "returning from a completed checkout confirms it server-side before any webhook"; `stripe.test.ts` → "creates a subscription-mode session on the connected account with Tymo's percent fee" | Pass (automated, memberships, stripe); Pass (browser, fake mode) |
| 5 | Subscription renewal paid | `memberships.test.ts` → "a paid renewal adds a ledger row and advances the period"; `membership-sync.test.ts` → "invoice before payment ends with one linked ledger row", "payment before invoice ends with one linked ledger row" | Pass (automated, memberships, membership-sync). Sandbox smoke renewal passed on rerun. |
| 6 | Failed renewal → past due, and recovery | `memberships.test.ts` → "a failed renewal makes the membership past due with the reason, and a paid retry recovers it", "the 0341 card pays now but its renewals fail"; `membership-sync.test.ts` → "a failed attempt records the reason in words; a paid invoice clears it; a late failure doesn't undo a payment" | Pass (automated, memberships, membership-sync); Pass (browser, fake mode) |
| 7 | Cancellation: at period end, now, resume | `memberships.test.ts` → "owner cancels at period end and resumes; staff can't", "owner cancels now"; `stripe.test.ts` → `setCancelAtPeriodEnd` and `cancelSubscriptionNow` tests ("cancels immediately without proration"); `stripe-map.test.ts` → "treats a flexible-mode cancel_at as cancel at period end" | Pass (automated, memberships, stripe, stripe-map) |
| 8 | Full refund | `booking-flow.test.ts` → "12: cancelling after approval refunds in full before the cutoff and refuses after"; `payments-engine.test.ts` → "customer cancel after approval: a refund row with no staff member, Tymo's fee returned"; `stripe.test.ts` → "refunds from the facility's balance and returns Tymo's fee in proportion" | Pass (automated, booking-flow, payments-engine, stripe) |
| 9 | Partial refund (owner only) | `booking-flow.test.ts` → "staff can only refund in full; the owner can refund part"; `payments-engine.test.ts` → "owner partial refund on cancel: refund row by the owner, proportional fee returned"; `finance.test.ts` → "refunds part, then the rest, recording who did it and Tymo's fee returned" | Pass (automated, booking-flow, payments-engine, finance); Pass (browser, fake mode): $10 of a $45 membership payment, "Partly refunded", $0.20 of Tymo's fee returned |
| 10 | Connect onboarding (Accounts v2, full Dashboard, fees and losses to Stripe; country and currency) | `stripe.test.ts` → "creates an Accounts v2 account: full Dashboard, facility pays fees, Stripe carries losses", "creates a v2 onboarding link", "maps account status", "uses the facility's country (lower case for Accounts v2) and currency"; `payments-connect.test.ts` → "creates the account in the facility's country and currency", "refreshes every status column and registers the wallet domain once charges work" | Pass (automated, stripe, payments-connect). Redbud hosted onboarding: blocked at the password step. |
| 11 | Fee calculation (rounding, override, fixed part, cap, subscription percent, proportional refund) | `fees.test.ts` (6 tests); `payments-engine.test.ts` → "uses the facility's fee override", "adds the fixed part of the fee", "never charges a fee larger than the payment, and a 0 override means no fee"; `booking-flow.test.ts` → "17: the 2% application fee is recorded on the booking and the payment"; `stripe.test.ts` → "omits a zero fee and fails loudly without a hosted URL" | Pass (automated, fees, payments-engine, booking-flow, stripe); Pass (browser, fake mode): $45 → Tymo fee $0.90 |
| 12 | Currency minor units, minimums, MRR | `packages/shared/src/money.test.ts` (9 tests); `payments-engine.test.ts` → "charges in the facility's currency"; staff `payments/model.test.ts` → "respects zero-decimal currencies"; staff `memberships/model.test.ts` → "enforces Stripe's minimum and interval limits" | Pass (automated, money, payments-engine, staff models) |
| 13 | Webhook signature rejection (wrong secret, changed body, stale timestamp, missing header, no secret, oversize body) | `webhook.test.ts` → `verifyStripeWebhook` tests (8), including "rejects stale timestamps (replay) outside the five-minute tolerance", "accepts any of several secrets…", "never echoes the secret, the header or the body in its errors"; `route.test.ts` → "accepts the second of two configured secrets", "rejects a bad signature with a generic 400 and logs the reason server-side only", "rejects a missing signature header", "answers 503 when no signing secret is configured", both 413 tests | Pass (automated, webhook, route.test) |
| 14 | Duplicate webhooks applied once | `route.test.ts` → "acknowledges a duplicate delivery"; `webhook.test.ts` → "reports duplicates and ignored events"; `ledger.test.ts` → "applies a duplicate delivery once"; `membership-sync.test.ts` → "duplicate event ids apply once" | Pass (automated, route.test, webhook, ledger, membership-sync) |
| 15 | Out-of-order webhooks (older snapshot ignored, no status regression) | `ledger.test.ts` → "never regresses a terminal state", "ignores an older snapshot that arrives after a newer one", "never moves a succeeded payment back, even on a newer snapshot"; `membership-sync.test.ts` → "an older snapshot never overwrites a newer one"; `stripe-events.test.ts` → "maps the embedded PaymentIntent, stamped with the event's creation time" | Pass (automated, ledger, membership-sync, stripe-events) |
| 16 | Interrupted transactions (failure rolls back; retry applies once) | `route.test.ts` → "answers 500 when processing fails so Stripe retries, logging one redacted line"; `webhook.test.ts` → "lets failures propagate so the route answers 500 and Stripe retries"; `stripe-events.test.ts` → "rethrows network and server errors so Stripe redelivers"; `finance.test.ts` → "a lost response records nothing, and the retry refunds exactly once"; `stripe.test.ts` → "rethrows network errors so the caller can retry instead of failing the booking" | Pass (automated, route.test, webhook, stripe-events, finance, stripe) |
| 17 | Unauthorized access (staff can't see finance, export, partial refund, manage plans or memberships) | `packages/platform/src/auth/permissions.test.ts` (4 tests); `finance.test.ts` → "keeps staff out of money views and actions"; `memberships.test.ts` → "staff can't create, edit or archive plans", "owner cancels at period end and resumes; staff can't" | Pass (automated, permissions, finance, memberships); Pass (browser, fake mode): no Payments tab for staff, owner-only notice on `/staff/payments`, export answers 403 |
| 18 | Cross-facility isolation | `isolation.test.ts` → "RLS hides B's rows inside withTenant(A), even with raw SQL and no tenant filter", "A's staff get not-found for B's booking ids and tokens", "missing tenant context returns no rows for the app role"; `finance.test.ts` → "never shows or refunds another facility's payment", "lists only this facility's payouts and disputes"; `ledger.test.ts` → "ignores payments that aren't Tymo's, other facilities' metadata and unknown accounts", "upserts payouts and keeps other facilities' payouts apart"; `memberships.test.ts` → "another facility's staff can't see or change a membership"; `membership-sync.test.ts` → "ignores a subscription whose metadata points at another facility's membership", "a checkout session can't take over another membership", "never links another facility's payment" | Pass (automated, isolation, finance, ledger, memberships, membership-sync, payments-rls). `payments-rls.test.ts` → "raw SQL inside withTenant(A) returns only A's rows in every payment table", "refuses writes into B from A's transaction and changes nothing on update" |
| 19 | Incorrect amounts (customer can't set a price; refund above remaining refused) | `booking-flow.test.ts` → "staff can only refund in full; the owner can refund part"; `finance.test.ts` → "validates the amount and what can be refunded here"; `memberships.test.ts` → "validates plan input"; staff `payments/model.test.ts` → `parseRefundAmount` tests | Pass (automated, booking-flow, finance, memberships, staff model) |
| 20 | Concurrent requests (double booking, double approve, double send, double refund) | `booking-flow.test.ts` → "4: two holds on one unit: one proceeds, the other is told the slot was taken", "4: the database itself rejects overlapping occupancy (SQLSTATE 23P01)", "submit is idempotent per checkout token", "6: approving twice captures once, for the exact amount"; `payments-engine.test.ts` → "two Send request taps on one checkout make one booking and one ledger row"; `finance.test.ts` → "two refunds at once: one goes through" | Pass (automated, booking-flow, payments-engine, finance) |
| 21 | Payout sync | `ledger.test.ts` → "upserts payouts and keeps other facilities' payouts apart"; `payments-reconcile.test.ts` → "adds missing payments, fixes mismatched ones, ignores non-Tymo sales, and is idempotent"; `stripe.test.ts` → "lists payouts on the connected account"; `stripe-events.test.ts` → "payout.* -> payout" | Pass (automated, ledger, payments-reconcile, stripe, stripe-events); Pass (browser, fake mode): seeded payouts shown. Listing sandbox payouts passed in the smoke run. Redbud payouts are blocked. |
| 22 | Disputes recorded | `ledger.test.ts` → "records a dispute, its status changes, and ignores stale snapshots"; `stripe-events.test.ts` → "charge.dispute.* -> dispute"; `stripe.test.ts` → "reads the refunded application fee from the platform and the dispute status" | Pass (automated, ledger, stripe-events, stripe). Sandbox dispute (card `…0259`): blocked pending Redbud onboarding. |
| 23 | Expiry and abandoned checkout release holds | `booking-flow.test.ts` → tests 5, 7, 8, 10, 11; `payments-engine.test.ts` → "sweep expiry: released", "abandoned checkouts never enter the ledger"; `memberships.test.ts` → "sweep expires checkouts left pending for over 24 hours"; `membership-sync.test.ts` → "an expired checkout expires a pending membership" | Pass (automated, booking-flow, payments-engine, memberships, membership-sync) |
| 24 | Live keys refused without opt-in | `stripe-client.test.ts` → "Stripe key guard" (4 tests), "removes keys and webhook secrets from log text" | Pass (automated, stripe-client) |
| 25 | Fake payments refused in production unless on purpose | `packages/shared/src/env.test.ts` → "fails closed in production when payments are simply missing", "allows production fake payments only on purpose", "does not block a Stripe-configured production service", "allows fake payments outside production" | Pass (automated, env) |
| 26 | Rate limits | `packages/platform/src/security/rate-limit.test.ts` (4 tests, including "fails open when the database is down"); `memberships.test.ts` → "rate limits checkout starts per client"; `finance.test.ts` → "limits refunds to 10 a minute per person", "is a no-op in demo mode and limited to once a minute in Stripe mode"; `apps/company-web/src/app/_lib/client-key.test.ts` (5 tests) | Pass (automated, rate-limit, memberships, finance, client-key) |
| 27 | Reconciliation | `payments-reconcile.test.ts` → "does nothing in demo (fake) mode", "adds missing payments, fixes mismatched ones, ignores non-Tymo sales, and is idempotent", "flags a payment Stripe shows differently when the ledger can't move backwards", "reconciles each facility at most once an hour in Stripe mode", "keeps sweeping when reconciliation fails, and skips it in demo mode" | Pass (automated, payments-reconcile) |
| 28 | Ledger written by the booking engine | `payments-engine.test.ts` → "booking engine writes the ledger" (10 tests); `ledger.test.ts` → "updates a booking payment with Stripe's actual fees", "mirrors a refund made in the Stripe Dashboard onto the booking", "merges the webhook for a refund Tymo made without double counting" | Pass (automated, payments-engine, ledger) |
| 29 | Finance dashboard numbers and transactions | `finance.test.ts` → "adds up this month in the facility's time zone and currency", "supports last month and custom ranges", "resolves presets at the facility's month boundary", transactions tests (5) | Pass (automated, finance); Pass (browser, fake mode): gross $455.00 − est. processing $15.01 − Tymo fee $9.10 = net $430.89 on the seeded demo |
| 30 | CSV export: escaping, formula guard, audit log | `finance.test.ts` → "escapes cells and guards against spreadsheet formulas", "exports every filtered row with local times and decimal amounts", "writes every export to the financial audit log" | Pass (automated, finance); Pass (browser, fake mode): staff get 403 |
| 31 | Provider errors stay server-side | `payments-engine.test.ts` → "shows customers friendly copy, never the provider's message"; `memberships.test.ts` → "a provider error gives a friendly message and closes the unopened membership"; `card-errors.test.ts` → "never echoes a bank's raw decline text", "always says no money moved" | Pass (automated, payments-engine, memberships, card-errors) |
| 32 | Recurring-charge consent required at join | `apps/company-web/src/components/memberships/memberships-ui.test.ts` → "requires the consent box and says why", "states the amount, the interval, automatic renewal and how to cancel" | Pass (automated, memberships-ui); Pass (browser, fake mode) |
| 33 | Apple Pay / Google Pay domain registration | `payments-connect.test.ts` → "only registers real public domains for wallets", "never lets wallet registration break onboarding", "skips wallet registration for a local company website"; `stripe.test.ts` → `registerWalletDomain` tests (5) | Pass (automated, payments-connect, stripe). Wallets on a real device: not run on staging. |
| 34 | Billing Portal configuration | `stripe.test.ts` → "creates a configuration on the connected account: card updates, invoices, cancel at period end, no plan switching", "reuses an active configuration and replaces an inactive or missing one"; `memberships.test.ts` → "Stripe mode: the billing portal uses the facility's stored configuration", "billing portal: demo link in fake mode, refused before checkout finishes" | Pass (automated, stripe, memberships). Sandbox Portal configuration and session passed. Redbud's browser flow is pending. |
| 35 | Fake checkout unavailable in Stripe mode | `memberships.test.ts` → "refuses checkout when the facility can't take payments in Stripe mode" (also checks `getFakeCheckout` returns nothing in Stripe mode) | Pass (automated, memberships) |
| 36 | Stripe object mapping (fees and net, cross-currency settlement, invoice → subscription link, subscription period on items) | `stripe-map.test.ts` | Pass (automated, stripe-map). Sandbox smoke verified fees, net and invoice links on a connected account. |
| 37 | Webhook event list matches the adapter | `stripe-events.test.ts` → "only subscribes to events the adapter maps, each once" | Pass (automated, stripe-events) |
| 38 | Demo seed (plans, members across statuses, payments, payouts) | `memberships.test.ts` → "the full demo seed includes members and can run twice", "seeds plans, members across statuses and their ledger rows; demo actions work on them"; `payments-seed.test.ts` | Pass (automated, memberships, payments-seed) |
| 39 | Staff screen models (labels, tones, filters, refund parsing) | `apps/company-services/src/components/staff/payments/model.test.ts`, `apps/company-services/src/components/staff/memberships/model.test.ts` | Pass (automated, staff models) |
| 40 | Join page at 375 px has no horizontal scroll | (manual) | Pass (browser, fake mode) |
| 41 | `SESSION_SECRET` required in production for checkout cookies | `packages/shared/src/env.test.ts` → "is required in production so checkout cookies can't use the public fallback", "falls back in development" | Pass (automated, env) |
| 42 | Smoke script against the sandbox | `npm run stripe:smoke` | Latest run had 25 passes, zero failures and one optional skip. |
| 43 | Test clocks on a connected account | Smoke script test-clock steps, or part B step B12 | Clock, initial subscription, paid renewal and failed renewal passed in the smoke rerun. |
| 44 | Real webhook deliveries from Stripe (signature, retries, Dashboard refund) | Part B steps B2, B9, B16 | Signed deliveries verified. Redbud refund and full session delivery review are pending. |

## Stripe smoke script (test mode only)

**Staging key and webhook check (2026-11-30).** Inside Railway, the
secret key created a sandbox PaymentIntent and the publishable key
retrieved it on the same connected account. The deployed server build
contained the configured publishable key. The probe canceled the
PaymentIntent without a charge, and staging processed its signed
creation and cancellation events.

**Latest staging smoke (2026-11-30).** After disabling the obsolete
sandbox webhook, the rerun on the same connected account had
**25 passes, 0 failures and 1 skip**. The paid and failed renewals,
period-end cancellation, and Portal cleanup passed. The optional wallet
domain check was skipped.

**Initial staging smoke (2026-11-30).** 21 passed, 4 failed, 1 skipped.
The script ran inside Railway on an existing charge-enabled sandbox
connected account. The initial billing invoice, booking hold, capture, partial
refund, fee calculation, decline, 3-D Secure requirement, and Billing
Portal session passed. The optional wallet check was skipped.

| Failed check | Observed result |
| --- | --- |
| Paid renewal | The renewal invoice was still draft after advancing the clock. |
| Failed renewal | The subscription was canceled when the check expected past due. |
| Cancel at period end, then undo | Stripe rejected the update to the already-canceled subscription. |
| Deactivate the smoke Billing Portal configuration | Stripe rejected the cleanup because the configuration was the account's default. |

Stripe Workbench showed delivery errors at an older sandbox endpoint
subscribed to `invoice.created`. Railway returned `Application not
found` at that endpoint, so the obsolete sandbox endpoint was disabled.
Stripe can delay draft invoice finalization when an endpoint subscribed
to `invoice.created` fails to acknowledge it.
[Stripe invoice finalization](https://docs.stripe.com/invoicing/integration/workflow-transitions#finalized)

`npm run stripe:smoke` runs `packages/platform/scripts/stripe-smoke.ts`
against **Stripe test mode**. It makes real Stripe calls through the
same provider code the app uses, to check that the API still answers in
the shapes Tymo's mappers expect. It is manual and opt-in; CI never runs
it.

1. Onboard a test connected account (charges enabled) in the sandbox.
2. In the staging `tymo-services` container via `railway ssh`:

   ```bash
   cd /app
   STRIPE_SMOKE_ACCOUNT=acct_... npm run stripe:smoke
   # optional: STRIPE_SMOKE_WALLET_DOMAIN=book.example.com also registers a wallet domain
   ```

3. It prints a PASS / FAIL / SKIP table and exits 1 on any FAIL.
4. It accepts only Stripe test keys. It attempts to cancel, archive or
   delete its test objects at the end. Deleting the clock also removes
   its customer and subscription.

## Stripe CLI recipes

Run the apps locally with test keys (`PAYMENTS_MODE=stripe` and a test
`STRIPE_SECRET_KEY` in `apps/tymo-services/.env.local`).

```bash
# 1. Forward connected-account events to local tymo-services.
stripe listen --all-snapshot --forward-connect-to localhost:3002/api/stripe/webhook
#    Copy the printed whsec_... into apps/tymo-services/.env.local as
#    STRIPE_WEBHOOK_SECRET and restart tymo-services.

# 2. Fire events on a test connected account.
stripe trigger payment_intent.succeeded --stripe-account acct_...
stripe trigger charge.dispute.created --stripe-account acct_...
stripe trigger payout.paid --stripe-account acct_...

# 3. Replay one event to check duplicate handling (expect "duplicate").
stripe events resend evt_... --stripe-account acct_...

# 4. Watch what tymo-services answered.
stripe logs tail
```

Triggered payment events create objects without Tymo metadata, so Tymo
should log them as **ignored**: they aren't Tymo bookings or
memberships. That is the expected result, and a useful check that a
facility's other Stripe sales stay out of Tymo. Triggered payouts are
recorded (payouts belong to the facility regardless of what was sold).

## End-to-end team test session

Run this before any facility demo and after any payments change. Allow
about 60 minutes for part A and 90 minutes for part B. Two people work
best: one as **renter/member** (phone), one as **owner/staff** (laptop).
Write the time, tester and result of each step in a shared checklist.

### A. Fake-mode walkthrough on the Railway demo

The public demo runs `PAYMENTS_MODE=fake`. No real Stripe objects exist;
cards are simulated. Sign in with the demo's one-tap owner and staff
accounts (`TYMO_DEMO=1`). The demo runs in production mode, so Tymo's fee
is whatever `TYMO_FEE_BPS` is set to there (0% if unset); locally it is 2%.

The "Last result" column shows the lead's local-dev run on 2026-11-28
(fake payments, fresh seed). Steps marked "Not run" haven't been checked
by hand yet; most are covered by automated tests (see the inventory).

| # | Action | Expected result | Where to check | Last result |
| --- | --- | --- | --- | --- |
| A1 | Renter books a field at `/book/redbud` with card `4242 4242 4242 4242` | "Requested" page with a private link | Renter's screen; staff **Approvals** shows the request | Not run |
| A2 | Renter books another slot with `4000 0000 0000 0002` | Decline message; checkout stays open; retry with 4242 works | Renter's screen | Not run |
| A3 | Staff approve the first request | "Approved. Charged … $X" | Staff app; owner's **Payments → Transactions** shows it as **Paid** | Not run |
| A4 | Owner opens **Payments** | Gross, estimated processing fees, Tymo fee and net add up (net = gross − refunds − processing − Tymo fee); held for approval, failed renewals, MRR and payouts shown | `/staff/payments` | Pass (browser, fake mode): $455.00 − $15.01 − $9.10 = $430.89; held $270; failed renewals $45; MRR $157.50 |
| A5 | Staff decline the second request | "Declined. Hold released…"; transaction shows **Released** | Staff app; Transactions | Not run |
| A6 | Staff cancel the approved booking | Only a full refund is offered to staff; refund succeeds | Staff booking page | Not run |
| A7 | Owner refunds part of a payment (a booking via Cancel, or a membership payment from its transaction page) | Confirm step; "Partly refunded"; remaining amount shown; Tymo fee returned in proportion | Transaction detail | Pass (browser, fake mode): $10 of $45, $35 left, $0.20 fee returned |
| A8 | Member opens `/book/redbud/memberships`, picks a plan, ticks the recurring-charge consent, pays `4242…` on the demo checkout (`/pay/fake/…`) | Join form refuses to submit without the consent box; after paying, the member page says "You're a member." and **Active** with the renewal date | Member page; staff **Members** list | Pass (browser, fake mode) |
| A9 | Join again with `4000 0000 0000 0002` | "Your card was declined."; stays on the checkout page; membership stays "Waiting for payment" | Demo checkout; staff list | Pass (browser, fake mode) |
| A10 | Join again with `4000 0027 6000 3184` | "Authenticate this payment" step; **Complete** activates the membership | Demo checkout; member page | Pass (browser, fake mode) |
| A10b | Join with `4000 0000 0000 0341`, then simulate a paid renewal on that member | First payment succeeds; the renewal fails anyway (this card fails on renewals) | Member detail shows **Payment failed** | Not run (automated: inventory #6) |
| A11 | Owner opens the A8 member → **Simulate a paid renewal** (demo-only panel) | New paid membership payment; renewal date moves forward | Member detail; Transactions | Not run (automated: inventory #5) |
| A12 | **Simulate a failed renewal** | Member detail **Payment failed**; member page says the last payment didn't go through and offers **Update card**; failed renewals on the dashboard | Member detail; member page; `/staff/payments` | Pass (browser, fake mode) |
| A13 | Owner taps **Cancel at end of period**, then **Keep membership**, then **Cancel now** | "Cancels <date>" → **Active** → **Cancelled** (no automatic refund) | Member detail; member page | Not run (automated: inventory #7) |
| A14 | Owner taps **Export** on Transactions | CSV downloads; amounts are plain decimals; a description starting with `=` gets a leading apostrophe | `/staff/payments/transactions` → Export; open in a spreadsheet | Not run (automated: inventory #30) |
| A15 | Sign in as **staff** (not owner) | No Payments tab; `/staff/payments` and transaction pages show an owner-only notice; `/staff/payments/export` answers 403 "Only the owner can export payments."; member list visible; no plan editing or cancel | Staff app | Pass (browser, fake mode) |
| A16 | Search and open a transaction | Search finds it; detail shows amount, Tymo fee, estimated Stripe fee, net | `/staff/payments/transactions` | Pass (browser, fake mode): $45, fee $0.90, est. Stripe fee $1.61, net $42.49 |

### B. Stripe test-mode walkthrough on staging

Run on a staging deployment with **test** keys, a public tymo-services
URL and the webhook endpoint from [STRIPE_SETUP.md](STRIPE_SETUP.md).
The 2026-11-30 session reached Stripe's hosted test onboarding. The
seeded payout record initially showed Connected and hid the button, so
the signed-in owner opened `/api/stripe/connect/start` directly. The route
created the test account linked to Redbud. Stripe requested a password,
and charges and payouts were still disabled at the end of the session.

| # | Action | Expected result | Where to check |
| --- | --- | --- | --- |
| B1 | Owner taps **Settings → Connect payouts**, completes onboarding with Stripe test data | Payouts card says **Connected** | Staff Settings; Stripe sandbox → Connect → Accounts |
| B2 | Check webhook delivery | `account.updated` delivered with 200 | Stripe → Developers → Webhooks → endpoint → event deliveries |
| B3 | Renter books with `4242 4242 4242 4242` | Request sent; PaymentIntent is **Uncaptured** for the full amount with the application fee | Stripe Dashboard (connected account view) → Payments |
| B4 | Staff approve | PaymentIntent **Succeeded**; application fee appears on the platform; Tymo transaction shows the actual Stripe fee after `charge.updated` | Stripe → Payments and Connect → Collected fees; `/staff/payments/transactions/<id>` |
| B5 | Renter books with `4000 0000 0000 9995` | Plain decline message; checkout stays open | Renter's screen; Stripe shows a failed attempt |
| B6 | Renter books with `4000 0027 6000 3184` | 3-D Secure dialog; completing it allows Send request; failing it shows a plain "check didn't go through" message | Renter's screen |
| B7 | Staff decline one request | PaymentIntent **Canceled**; no fee | Stripe Payments |
| B8 | Owner refunds part of an approved booking (via Cancel) | Stripe refund for that amount; application fee refunded in proportion | Stripe payment detail → Refunds; Connect → Collected fees |
| B9 | Refund a payment **in Stripe's Dashboard** directly | Tymo transaction shows the refund within a minute (webhook), with no Tymo staff member named | Transaction detail |
| B10 | Member joins with `4242…` on Stripe Checkout | Member page goes from "Confirming payment" to **Active**; subscription has `application_fee_percent` | Member page; Stripe → Subscriptions |
| B11 | Member opens **Manage billing** | Stripe Billing Portal opens with the facility's name; can update card, see invoices, cancel at period end | Portal; staff member detail shows "Cancels <date>" |
| B12 | Renewal with a test clock (engineer drives): in the facility's account create a test clock, a customer on it and a subscription on a Tymo plan price whose metadata names an existing Tymo membership (`tenant_id`, `membership_id`, `plan_id`); advance one period | Renewal invoice paid; Tymo records the payment and the new period end. Without that metadata Tymo correctly ignores it | Stripe → Billing → Test clocks; Tymo member detail. The Stripe smoke rerun verified connected-account renewals. Checkout-created members can't be moved onto a test clock |
| B13 | Failed renewal: in the Stripe Dashboard, give the B12 test-clock customer the `4000 0000 0000 0341` card as default, then advance the clock to the next renewal | Renewal fails; status **Payment failed**; Smart Retries scheduled; member page asks for a new card | Member page; staff list; Stripe invoice |
| B14 | Pay a booking with `4000 0000 0000 0259` and approve | A dispute opens shortly after capture; the dashboard shows it under Disputes with the evidence due date; Tymo fee not returned | Stripe → Disputes; `/staff/payments` |
| B15 | Owner taps **Sync with Stripe** | Confirmation; no differences reported (or differences in plain words) | `/staff/payments` |
| B16 | Check all webhook deliveries for the session | Every delivery 200; no 400/500. Any 500 retried and then 200 | Stripe → Webhooks → endpoint → deliveries |
| B17 | Payouts | Test payouts appear with status and arrival date after `payout.*` events or Sync | `/staff/payments/payouts`; Stripe → Balances → Payouts |

#### Staging results, 2026-11-30

| Step | Result |
| --- | --- |
| B1 | Blocked at Stripe's password step. The Redbud test account exists and still needs onboarding. |
| B2 | Pass. Staging processed two signed `account.updated` events for Redbud. |
| B3 | Blocked. The booking and field availability pages loaded. Redbud card checkout awaits onboarding. |
| B4 | Blocked. Requires an authorized test booking from B3. |
| B5 | Blocked. Requires Redbud card checkout. |
| B6 | Blocked. Requires Redbud card checkout and the browser authentication dialog. |
| B7 | Blocked. Requires an authorized test booking to decline. |
| B8 | Blocked. Requires an approved and captured test booking. |
| B9 | Blocked. Requires a captured Redbud test payment to refund in Stripe. |
| B10 | Blocked. Requires Redbud's connected account to accept membership payments. |
| B11 | Blocked. Requires an active Redbud test membership. |
| B12 | Blocked. Requires a Redbud plan price and membership for the test-clock fixture. |
| B13 | Blocked. Requires the B12 clock and subscription. |
| B14 | Blocked. Requires Redbud checkout and staff approval. |
| B15 | Pass. The owner's sync reported zero items checked and everything matched. |
| B16 | Partial. Workbench showed HTTP 200 for the reviewed deliveries to the new endpoint. The full walkthrough had yet to generate its events. |
| B17 | Blocked. Stripe payouts were disabled on Redbud's test account. |

After the session: note any failed step with the time and the Stripe
event id, and file it. Don't paste keys, secrets or customer details into
the ticket.
