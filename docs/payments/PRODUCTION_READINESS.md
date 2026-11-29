# Payments production readiness

What has to be true before a real facility takes real money through
Tymo, who owns each item, and where it stands. Also: support runbooks and
the first team testing session.

> **Status (2026-11-28).** Updated after the code was integrated on
> `payments-stripe-connect` and the lead's test run: typecheck, lint, 458
> automated tests and the three app builds passed, and the fake-mode
> flows were checked in a browser. **Nothing has been run against real
> Stripe yet** (no test keys). Status values: **Done**, **Not done**,
> **Needs decision**.

## Checklist

### Stripe account and legal

| Item | Owner | Status |
| --- | --- | --- |
| Tymo Stripe account created; each founder has their own login with two-step authentication | Founders | Not done |
| Sandbox `Tymo staging` with Connect configured (responsibilities, onboarding countries, branding) | Founders | Not done |
| TYMO LLC details ready for live activation: legal name, EIN, address, representative, bank account, support email/phone, website | Founders | Not done |
| Platform account activated in live mode | Founders | Not done |
| Live Connect settings repeated (branding, onboarding options, platform profile) | Founders | Not done |
| Facility agreement covering Tymo's fee, who pays Stripe fees, refunds, disputes, data handling | Founders | Needs decision |
| Terms and privacy text on booking and membership pages, including recurring-charge consent wording | Founders | Needs decision |
| Platform fee rate (`TYMO_FEE_BPS`) and per-facility overrides | Founders | Needs decision |
| Sales tax approach (Stripe Tax off; facility responsible) confirmed with an accountant | Founders | Needs decision |
| Launch country and currency (US / USD) | Founders | Needs decision (recommended: US/USD only) |

### Configuration

| Item | Owner | Status |
| --- | --- | --- |
| Staging Railway environment with its own Postgres, test keys, `PAYMENTS_MODE=stripe` | Engineering | Not done |
| `PAYMENTS_MODE` set explicitly (`stripe` or `fake`) on every booking service in every Railway environment. Production refuses fake payments that weren't chosen on purpose, so a service without it and without a Stripe key won't take bookings | Engineering | Not done |
| Public domains for staging tymo-services (webhook) and company services (onboarding return) | Engineering | Not done |
| Test webhook endpoint ("events on connected accounts", `STRIPE_WEBHOOK_EVENTS`) and `STRIPE_WEBHOOK_SECRET` on staging tymo-services | Engineering | Not done |
| `SESSION_SECRET` and `CRON_SECRET` set per environment; `TYMO_INTERNAL_CRON=1` on one tymo-services instance | Engineering | Not done for staging |
| Production environment: separate database, live keys, `TYMO_ALLOW_LIVE_PAYMENTS=1`, live webhook endpoint with its own secret, deliberate `TYMO_FEE_BPS` | Engineering | Not done (needs founder sign-off) |
| `TYMO_DEMO` and `TYMO_SEED_DEMO` unset on any real-facility deployment | Engineering | Not done |
| Email delivery (`RESEND_API_KEY`, verified `EMAIL_FROM` domain) on production | Engineering | Not done |
| Public demo remains `PAYMENTS_MODE=fake` with no Stripe keys | Engineering | Done |

### Code

| Item | Owner | Status |
| --- | --- | --- |
| Payment contracts: migration `0001_payments`, provider interface, permissions, DTOs | Engineering | Done |
| Booking holds, capture, release, refunds on Stripe | Engineering | Done (automated tests with a mocked Stripe; not yet run against Stripe test mode) |
| Webhook: multi-secret verification, 1 MB limit, re-fetch, full event list | Engineering | Done (automated tests) |
| Ledger appliers, reconciliation (`reconcileTenant`, hourly in the sweep) | Engineering | Done (automated tests) |
| Memberships: plans, Checkout, portal, cancel/keep, sync, demo seed | Engineering | Done (automated tests; fake-mode browser check) |
| Staff finance dashboard, transactions, refunds, payouts, CSV export (audit logged) | Engineering | Done (automated tests; fake-mode browser check) |
| Per-facility fee resolution in bookings and memberships | Engineering | Done |
| Connected account country/currency from tenant | Engineering | Done |
| Apple Pay / Google Pay domain registration per facility | Engineering | Done in code (needs a real-device check on staging) |
| Live keys refused without opt-in | Engineering | Done (automated tests) |
| Rate limiting on public and owner money endpoints | Engineering | Done (automated tests) |
| Refuse fake payments in production unless chosen on purpose | Engineering | Done (`env.test.ts`) |
| Test for the production `SESSION_SECRET` check and a raw-SQL RLS test on the payment tables ([SECURITY_AUDIT.md](SECURITY_AUDIT.md) R12) | Engineering | Done |

### Testing

| Item | Owner | Status |
| --- | --- | --- |
| `npm run typecheck`, `npm run lint`, `npm test` green; production builds compile | Engineering | Done (458 tests; 2026-11-28) |
| Every scenario in [PAYMENT_TESTING.md](PAYMENT_TESTING.md) mapped to a passing test | Engineering | Done except two small gaps (`SESSION_SECRET` test, raw-SQL RLS test on payment tables) and the Stripe-only scenarios |
| `npm run stripe:smoke` passes against the sandbox | Engineering | Not done (needs Stripe test keys) |
| Fake-mode team session (part A) | Founders + Engineering | Partly done: the lead checked the membership, refund, dashboard and permission steps locally; the full session on the Railway demo hasn't been run |
| Stripe test-mode team session (part B) passed on staging | Founders + Engineering | Not done (needs Stripe test keys and staging) |
| Test clocks on a connected account confirmed (or alternative renewal test agreed) | Engineering | Not done (needs Stripe test keys) |
| Security review of [SECURITY_AUDIT.md](SECURITY_AUDIT.md) | Engineering | Done for code and automated tests; the Stripe test-mode items and Railway's client-IP header remain |

### Operations and monitoring

| Item | Owner | Status |
| --- | --- | --- |
| Stripe webhook failure emails go to a shared Tymo inbox (Stripe emails when an endpoint keeps failing) | Founders | Not done |
| Railway log alerts for `[stripe] … failed`, `StripeKeyError`, `Payments are not configured`, `SESSION_SECRET is not set`, `[rate-limit] … allowing` | Engineering | Not done |
| Uptime check on tymo-services `/api/health` | Engineering | Not done |
| Hourly reconciliation running and its discrepancies visible (logged; "Last synced" on the dashboard) | Engineering | Done in code; confirm on staging |
| Database backups enabled on the production Postgres, restore tested once | Engineering | Not done |
| Who is on call for payment issues during the pilot | Founders | Needs decision |

### Support and runbooks

| Item | Owner | Status |
| --- | --- | --- |
| Runbooks below reviewed by the founders | Founders | Not done |
| Facility onboarding checklist: Billing settings, payout schedule, statement descriptor, dispute contact | Founders | Not done |
| Support contact shown to renters and members (facility phone, then email) | Engineering | Done (member page points to the front desk; `memberships-ui.test.ts`) |

## What still blocks onboarding the first paying facility

Honest list, in order:

1. **TYMO LLC live activation.** Without the EIN and business details,
   Tymo's platform can't create live connected accounts or receive fees.
2. **Founders' decisions**: fee rate, facility agreement, terms and
   consent text, sales tax position. See [BUSINESS_DECISIONS.md](BUSINESS_DECISIONS.md).
3. **A real Stripe test-mode run.** The code passes its automated tests
   and fake-mode browser checks, but nobody has run it against Stripe
   yet. Needed: a staging environment (public webhook URL, separate
   database, test keys), `npm run stripe:smoke`, and part B of the team
   session.
4. **Production environment** built separately from the demo, with
   `PAYMENTS_MODE=stripe`, live keys and `TYMO_ALLOW_LIVE_PAYMENTS=1` only
   after written sign-off.
5. **The facility's own Stripe onboarding** completed (their EIN, bank
   account), and their Billing settings set.

No longer a blocker: production now refuses fake payments unless they
were chosen on purpose, so a missing Stripe key can't quietly confirm
unpaid bookings.

Bookings alone (no memberships) need all five; memberships add the
Billing settings in item 5 and the membership steps of part B.

## Runbooks

### A payout failed

1. Owner sees **Failed** on `/staff/payments/payouts` with Stripe's
   reason (for example "bank account closed").
2. The facility fixes its bank details in **its own** Stripe Dashboard
   (Settings → Payouts). Tymo cannot change a facility's bank account.
3. Stripe retries or the facility triggers a new payout. Tymo updates
   from `payout.*` webhooks or **Sync with Stripe**.
4. If Stripe has paused payouts (Settings payouts card shows
   "Restricted" with requirements), the facility completes the listed
   requirements in Stripe.

### A dispute (chargeback) opened

1. Owner sees it under **Disputes** on `/staff/payments` with the
   evidence due date and a **Respond in Stripe** link.
2. The facility responds in **its own** Stripe Dashboard (Payments →
   Disputes) before the due date: booking confirmation, private link
   activity, waiver acceptance time, emails. Tymo staff can help gather
   these from the booking page.
3. The disputed amount and Stripe's dispute fee come out of the
   facility's balance. Tymo's application fee is not returned
   automatically (decision in [BUSINESS_DECISIONS.md](BUSINESS_DECISIONS.md#disputes-and-tymos-fee)).
4. Outcome (won/lost) arrives by webhook; no action in Tymo.

### A refund is needed

| Situation | Who | Where |
| --- | --- | --- |
| Cancel a booking with full refund | Staff or owner | Booking page → Cancel → Full refund |
| Partial or no refund on a booking | Owner | Booking page → Cancel |
| Refund a membership payment | Owner | `/staff/payments/transactions/<id>` → Refund |
| Refund made in Stripe's Dashboard | Facility | Tymo picks it up by webhook; the transaction lists it as "in Stripe" instead of a staff name |

If a refund fails: the page shows a plain message and nothing changes in
Tymo. Check the facility's Stripe balance (refunds need funds) and retry.
A refund that Stripe marks failed later shows **Failed** on the
transaction.

### Webhooks are failing

1. Stripe → Developers → Webhooks → the endpoint → failed deliveries.
2. Read the response code:

   | Code | Meaning | Fix |
   | --- | --- | --- |
   | 400 | Signature didn't verify | `STRIPE_WEBHOOK_SECRET` on tymo-services doesn't match this endpoint (or the test/live secrets are swapped) |
   | 413 | Body over 1 MB | Shouldn't happen; report it |
   | 500 | Tymo failed to apply it | Read tymo-services logs for the event id; fix; Stripe retries automatically |
   | 503 | No secret configured | Set `STRIPE_WEBHOOK_SECRET` and redeploy |
   | Timeout / no response | Service down or not public | Check `/api/health` and the public domain |

3. After the fix, use **Resend** on failed events in Stripe or have the
   owner tap **Sync with Stripe**. Re-sent events are applied once.
4. Stripe retries for up to three days in live mode, then disables the
   endpoint after repeated failures and emails the account. Re-enable it
   in the Dashboard.

### A booking or membership looks wrong

1. Owner taps **Sync with Stripe**; it reports differences in words.
2. Compare the Tymo transaction with the payment in the facility's
   Stripe Dashboard (**Open in Stripe Dashboard** on the transaction
   page). Stripe wins.

### A service says "Payments are not configured"

A production booking service has no Stripe key and wasn't marked as a
demo, so it refuses to take payments rather than fake them. Set
`PAYMENTS_MODE=stripe` with `STRIPE_SECRET_KEY` (real facility) or
`PAYMENTS_MODE=fake` (demo only) on that service and redeploy.
3. File an issue with the transaction id and Stripe event ids only (no
   customer details, no keys).

## First live team testing session (Stripe test mode)

"Live" here means the whole team, together, on a deployed staging
environment, with Stripe in **test mode**. No real money.

**Before the session (Engineering):**

1. Staging deployed from `payments-stripe-connect` with test keys,
   `PAYMENTS_MODE=stripe`, its own database, public tymo-services and
   company services domains, webhook endpoint configured.
2. `npm test` green; `npm run stripe:smoke` passed against the sandbox.
3. A fictional test facility seeded or created ("Redbud Soccer Complex"),
   with at least two fields, one membership plan, an owner and a staff
   login for the testers.
4. Share the staging URLs and test logins in the team's password
   manager, not in chat.

**Roles (minimum three people):**

| Role | Device | Does |
| --- | --- | --- |
| Owner | Laptop | Onboarding, dashboard, refunds, memberships, sync, export |
| Staff | Phone | Approvals, declines, full-refund cancels |
| Customer | Phone (with a wallet for Apple/Google Pay if possible) | Bookings, membership join, Billing Portal |
| Note-taker (optional) | Laptop with Stripe Dashboard open | Checks each step in Stripe and records results |

**Script:** run [PAYMENT_TESTING.md part B](PAYMENT_TESTING.md#b-stripe-test-mode-walkthrough-on-staging)
steps B1 to B17 in order. For each step record: time, tester, pass/fail,
Stripe object or event id when it failed.

**Then check together (15 minutes):**

1. Owner dashboard gross, refunds, fees and net match the Stripe
   Dashboard for the facility's account for the session window.
2. Every webhook delivery for the session answered 200.
3. Staff could not reach owner-only pages by typing their URLs.
4. Customer-facing messages were plain and never showed Stripe error
   codes.

**Sign-off:** the session passes when every step passes or has an agreed
follow-up that is not a blocker. Record the result and the commit tested
in `AGENT_NOTES.md`.
