# Payments documentation

Tymo takes payments with **Stripe Connect direct charges** on each
facility's own Stripe account. Bookings hold the card and charge it on
staff approval; memberships are Stripe subscriptions; Tymo takes an
application fee; Stripe is the source of truth and Tymo keeps a ledger
copy for the staff dashboard.

| Document | Read it when | Audience |
| --- | --- | --- |
| [PAYMENT_ARCHITECTURE.md](PAYMENT_ARCHITECTURE.md) | You need to understand how money moves, with a worked $60 example, diagrams, the data model and the module map | Everyone; engineers start here |
| [STRIPE_SETUP.md](STRIPE_SETUP.md) | You're setting up Stripe: account, sandbox, Connect, keys, webhook, test cards, CLI | Founders, engineers |
| [PAYMENT_TESTING.md](PAYMENT_TESTING.md) | You're running or checking tests, or running a team test session | Engineers, founders for the sessions |
| [RAILWAY_DEPLOYMENT.md](RAILWAY_DEPLOYMENT.md) | You're deploying: variables per service, the migration, environments, rollback, what never to do | Engineers |
| [SECURITY_AUDIT.md](SECURITY_AUDIT.md) | You're reviewing security: threats, controls, endpoint audit, findings, open risks | Engineers, founders |
| [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) | You want to know what's left before the first paying facility, and the support runbooks | Founders, engineers |
| [BUSINESS_DECISIONS.md](BUSINESS_DECISIONS.md) | A founder decision is needed: fee rate, refunds, disputes, tax, countries | Founders |

## Status of these docs

Checked on 2026-11-28 against the integrated code on the
`payments-stripe-connect` branch.

| Verified | Not verified yet |
| --- | --- |
| Typecheck, lint and the production builds of the three booking apps pass | Anything against real Stripe: no test keys were available |
| 458 automated tests pass (Stripe is simulated in them) | `npm run stripe:smoke` |
| Fake-mode browser checks: membership join, declined and authentication cards, partial refund, simulated failed renewal, owner dashboard numbers, staff permission limits, 375 px layout | Part B of the team session (Stripe test mode on staging) |
| | Stripe facts marked "check with Stripe" or "needs Stripe test keys" in these docs (test clocks on connected accounts, fee and dispute details, wallet setup) |

Test-by-test results are in [PAYMENT_TESTING.md](PAYMENT_TESTING.md).

Since 2026-11-30 (branch `tymo-backend-api`) company apps reach payments
only through the company API. STRIPE_SETUP.md and RAILWAY_DEPLOYMENT.md
are updated for that: every Stripe variable lives on `tymo-services` in
the Tymo Railway project. Other docs here may still say "all three
booking services"; read that as tymo-services.

## Ground rules

- No live Stripe keys anywhere except production, and only with
  `TYMO_ALLOW_LIVE_PAYMENTS=1` and written founder sign-off.
- Keys and signing secrets live only in Railway variables or your own
  `.env.local`. The repository is public.
- Test data uses the fictional "Redbud Soccer Complex". No real facility,
  staff or customer names in code, seeds, tests or docs.
- The public demo always runs fake payments.

## Quick reference

| Thing | Value |
| --- | --- |
| Where keys go | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (build time), `PAYMENTS_MODE`, `TYMO_FEE_BPS`: tymo-services in the Tymo project only. Test mode: staging environment |
| Webhook URL | `<public tymo-services URL>/api/stripe/webhook`, events on connected accounts. `npm run stripe:webhook` creates the test endpoint |
| Smoke test | `npm run stripe:smoke` inside staging tymo-services via `railway ssh` |
| Event list | `STRIPE_WEBHOOK_EVENTS` in `packages/platform/src/payments/stripe-events.ts` |
| Stripe API version | `2026-11-18.endive` (stripe-node 23.2.0), pinned in `stripe-client.ts` |
| Fee setting | `TYMO_FEE_BPS` (default), `tenants.platform_fee_bps` (per facility), `tenants.platform_fee_fixed_cents` |
| Fake mode | `PAYMENTS_MODE=fake`, or no Stripe key outside production. In production, fake payments need `PAYMENTS_MODE=fake` or a demo flag. Cards: `4242…` ok, `4000 0000 0000 0002` declines, `4000 0027 6000 3184` needs authentication and `4000 0000 0000 0341` fails on renewal (memberships) |
| Migration | `packages/db/drizzle/0001_payments.sql` (additive), applied on tymo-services start |
| Permissions | `packages/platform/src/auth/permissions.ts` |
