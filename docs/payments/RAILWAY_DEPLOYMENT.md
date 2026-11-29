# Railway deployment for payments

What each Railway service needs for payments, how the new migration is
applied, how to keep local, staging and production apart, and what must
never be done without explicit authorization. General Railway setup
(build commands, Railpack, readiness paths, service names) is in
[docs/DEPLOY.md](../DEPLOY.md).

> **Status (2026-11-28).** Checked against the integrated code on
> `payments-stripe-connect`. The three booking apps build and the
> automated tests pass. **No Railway staging deployment with Stripe test
> keys has been made yet**, so the staging and production steps below are
> instructions, not a record of something already done.

## Three environments

| | Local | Railway staging | Railway production |
| --- | --- | --- | --- |
| Purpose | Development on a laptop | Team testing with Stripe **test** mode | Real facilities, real money |
| `PAYMENTS_MODE` | unset or `fake` | `stripe` | `stripe` |
| Stripe keys | none (or your own `sk_test_` for the CLI) | `sk_test_`, `pk_test_` from the Tymo sandbox | `sk_live_`, `pk_live_` |
| `TYMO_ALLOW_LIVE_PAYMENTS` | unset | **unset** | `1` |
| Webhook secret | from `stripe listen` | the sandbox endpoint's `whsec_` | the **live** endpoint's own `whsec_` |
| Database | embedded PGlite | its own Railway Postgres | its own Railway Postgres, never shared |
| `TYMO_FEE_BPS` | unset (dev default 200) | `200` or the rate under test | set deliberately (production default is 0) |
| Demo flags | n/a | `TYMO_DEMO` and `TYMO_SEED_DEMO` allowed | **never** set |

The public demo (the facility proposal and the Redbud sample) is a fourth
case: it runs `PAYMENTS_MODE=fake` with no Stripe keys, and stays that way.
Railway services run with `NODE_ENV=production`, and in production the
app **refuses fake payments that weren't chosen on purpose**: a service
needs `PAYMENTS_MODE=fake` or one of the demo flags (`TYMO_DEMO`,
`TYMO_SEED_DEMO`, `TYMO_PUBLIC_PREVIEW`), otherwise any payment step fails
with "Payments are not configured" (`PaymentsNotConfiguredError`). Set
`PAYMENTS_MODE` explicitly on every booking service anyway, so nobody has
to remember which flag allows what. On the demo, Tymo's fee shows as 0%
unless `TYMO_FEE_BPS` is set there.

Use a separate Railway **environment** (or project) for staging so it has
its own Postgres and variables. Never point staging at production's
database or production at staging's Stripe sandbox.

### The staging environment that exists today (set up 2026-11-28)

A `staging` environment in the booking demo's Railway project, duplicated
from `production`, with its own empty Postgres (seeded with the fictional
Redbud demo on first boot) and the same deploy branch.

| Service | Staging URL | What changed from production |
| --- | --- | --- |
| `advance-web` (company web) | https://advance-web-staging.up.railway.app | `TYMO_PUBLIC_PREVIEW` and `TYMO_REQUEST_COPY_TO` removed (checkout on, no emails to the team inboxes); `TYMO_DEMO=1` so `/` opens the Redbud demo; `TYMO_SERVICES_URL` = staging Tymo services; health check `/facility/redbud` (the proposal profile page only exists in preview mode) |
| `redbud-staff` (company services) | https://redbud-staff-staging.up.railway.app | Public domain (one-tap demo sign-in: anyone with the link can act as the fictional owner, so share it only with the team) |
| `tymo-services` | https://tymo-services-staging.up.railway.app | Public domain; webhook at `/api/stripe/webhook` |

All three: `COMPANY_WEB_URL` and `COMPANY_SERVICES_URL` point at the staging
URLs above, `TYMO_FEE_BPS=200`, and `PAYMENTS_MODE=fake` **until the Stripe
test keys are added**. To switch staging to Stripe test mode, set on the
staging environment only: `STRIPE_SECRET_KEY` (all three services),
`NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (`advance-web`; it is read at build
time, so the deploy must rebuild), `STRIPE_WEBHOOK_SECRET` (`tymo-services`),
and `PAYMENTS_MODE=stripe` (all three). Then connect payouts from the staff
app's Settings before taking any payment: the seeded demo facility carries
a placeholder `acct_fake_` id that onboarding replaces with a real test
account. `SESSION_SECRET` was copied from production; rotate it in staging
if you want the environments fully independent.

## Variables by service

Service names are in [docs/DEPLOY.md](../DEPLOY.md). "Company web" is the
renter-facing site, "company services" the staff app.

| Variable | tymo-services | company web | company services | Marketing site | Notes |
| --- | :---: | :---: | :---: | :---: | --- |
| `DATABASE_URL` | ✓ | ✓ | ✓ | | Same booking database on all three; role must be able to `SET ROLE tymo_app` |
| `PAYMENTS_MODE` | ✓ | ✓ | ✓ | | `stripe` or `fake`; set the same value on all three. Always set it: in production, an unset value with no Stripe key and no demo flag stops payments |
| `STRIPE_SECRET_KEY` | ✓ | ✓ | ✓ | | Secret; server only |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | | ✓ | | | Read at **build** time; redeploy after changing it |
| `STRIPE_WEBHOOK_SECRET` | ✓ | | | | Secret; comma-separate to accept two during a rotation |
| `TYMO_ALLOW_LIVE_PAYMENTS` | prod only | prod only | prod only | | `1` only in production; without it a live key is refused |
| `TYMO_FEE_BPS` | ✓ | ✓ | ✓ | | Same value on all three, or fees and the dashboard disagree |
| `SESSION_SECRET` | ✓ | ✓ | | ✓ | Secret. Required in production: the company web checkout cookies refuse to work without it |
| `CRON_SECRET` | ✓ | | | | Protects `/api/cron/tick` (sweep, expiry, reconciliation) |
| `TYMO_INTERNAL_CRON` | ✓ | | | | `1` on a single tymo-services instance runs the sweep every minute |
| `COMPANY_WEB_URL` | ✓ | ✓ | ✓ | | Public HTTPS URL. Used for booking links, Checkout success/cancel URLs, Billing Portal return, connected account website, wallet domain |
| `COMPANY_SERVICES_URL` | ✓ | ✓ | ✓ | | Must be reachable **by the owner's browser** for Connect onboarding return and refresh |
| `TYMO_SERVICES_URL` | ✓ | ✓ | ✓ | | Base URL of tymo-services |
| `RESEND_API_KEY`, `EMAIL_FROM` | ✓ | ✓ | ✓ | ✓ | Email delivery |
| `TYMO_DEMO`, `TYMO_SEED_DEMO` | demo/staging only | | demo/staging only | | Never for a real facility. Either one (or `TYMO_PUBLIC_PREVIEW` on company web) also allows fake payments in production |
| `STRIPE_SMOKE_ACCOUNT` | | | | | Local only, for `npm run stripe:smoke` |

**Public URLs needed for Stripe test mode on staging.** The current demo
keeps tymo-services and the staff app private. For Stripe:

1. **tymo-services** needs a public domain so Stripe can reach
   `/api/stripe/webhook`. Only that route (and `/api/health`) must work
   publicly; `/admin` stays behind its sign-in and `/api/cron/tick`
   behind `CRON_SECRET`.
2. **company services** needs a public domain for the owner to return
   from Stripe onboarding. Staff routes stay behind staff sign-in.
3. **company web** needs its public HTTPS domain for Apple Pay / Google
   Pay (registered per connected account).

## The payments migration

`packages/db/drizzle/0001_payments.sql` is **additive only**:

- New enum types: `ledger_status`, `payment_kind`, `refund_status`,
  `payout_status`, `membership_interval`, `membership_status`.
- New tables: `payment_transactions`, `payment_refunds`,
  `payment_disputes`, `payouts`, `membership_plans`, `memberships`,
  `rate_limit_buckets`.
- New columns with defaults or nullable: 10 on `tenants` (currency `usd`,
  country `US`, fee override null, fixed fee 0, payout and requirement
  flags), 3 on `stripe_events`.
- New indexes and foreign keys. **No drops, renames or type changes.**

**How it is applied.** tymo-services runs `db:prepare`
(`packages/company/scripts/prepare.ts`) before it starts listening. It
takes a Postgres advisory lock so only one instance migrates, applies
pending Drizzle migrations, then re-runs the idempotent custom SQL in
`packages/db/drizzle/custom/`, which grants the app role access to the
new tables and turns on forced row-level security for every table with a
`tenant_id`. No manual SQL is needed.

**Deploy order.**

1. Deploy **tymo-services** first and wait until `/api/health` returns
   `{"status":"ok"}`. Its logs say "Migrations applied; …".
2. Then deploy company services and company web. Their new code reads
   the new columns and tables.

## Webhook endpoint per environment

| Environment | Stripe mode | Endpoint URL | Secret goes to |
| --- | --- | --- | --- |
| Local | Sandbox via CLI | `localhost:3002/api/stripe/webhook` (forwarded by `stripe listen`) | `apps/tymo-services/.env.local` |
| Staging | Sandbox / test | `https://<staging tymo-services domain>/api/stripe/webhook` | staging tymo-services `STRIPE_WEBHOOK_SECRET` |
| Production | Live | `https://<production tymo-services domain>/api/stripe/webhook` | production tymo-services `STRIPE_WEBHOOK_SECRET` |

Each endpoint listens to **events on connected accounts** with the
`STRIPE_WEBHOOK_EVENTS` list. Steps: [STRIPE_SETUP.md](STRIPE_SETUP.md#5-webhook-endpoint).
Test and live endpoints are separate objects in Stripe with separate
signing secrets; never copy one into the other environment.

## Health checks after a deploy

| Check | Expected | Where |
| --- | --- | --- |
| tymo-services `/api/health` | `{"status":"ok"}` (checks the database and migrated schema) | Browser or Railway readiness |
| company services `/staff/login` | Sign-in page loads | Browser |
| company web booking page | Fields load; in Stripe mode the payment step shows Stripe's card form | Browser |
| Webhook deliveries | Recent deliveries answered 200 | Stripe → Developers → Webhooks → endpoint |
| Send a test event | 200, and tymo-services logs one `[stripe] <type> <id> … applied`, `ignored` or `duplicate` line | `stripe trigger … --stripe-account acct_...` (a Dashboard test event has no connected account, so it is logged as ignored) |
| Owner **Payments** page | Loads; "Last synced" recent after **Sync with Stripe** | `/staff/payments` |
| Logs | No `StripeKeyError`, no `Payments are not configured`, no `SESSION_SECRET is not set`, no repeated `[stripe] … failed` | Railway logs per service |

What the two configuration errors mean:

- `StripeKeyError`: the key is missing, isn't a secret key, or is a live
  key without `TYMO_ALLOW_LIVE_PAYMENTS=1`. The message never contains
  the key.
- `Payments are not configured` (`PaymentsNotConfiguredError`): a
  production service has no Stripe key and wasn't marked as a demo. Set
  `PAYMENTS_MODE=stripe` plus the key, or `PAYMENTS_MODE=fake` for a demo.

## Rollback

- **App code:** redeploy the previous successful deployment in Railway.
  The additive schema stays; older code ignores the new tables and
  columns. The Drizzle journal on the older code doesn't know `0001`, and
  the migrator only applies newer migrations, so nothing is undone or
  re-run.
- **Do not drop** the new tables or columns to roll back. They hold
  ledger and membership data and are harmless to older code.
- **Stripe:** a rollback doesn't undo anything in Stripe. Holds, charges,
  refunds and subscriptions created by the newer code stay in Stripe.
  After redeploying the newer code again, **Sync with Stripe** (or the
  hourly reconciliation) brings the ledger up to date; webhooks that
  failed in between are retried by Stripe for up to three days in live
  mode.
- **Webhook secret:** if a rotation broke deliveries, put both secrets in
  `STRIPE_WEBHOOK_SECRET` (`new,old`) and redeploy tymo-services.

## Never do these without explicit authorization

Each needs a named founder's go-ahead in writing, in advance:

1. Put a live Stripe key (`sk_live_`, `rk_live_`, `pk_live_`) on any
   service, or set `TYMO_ALLOW_LIVE_PAYMENTS=1`.
2. Switch the public demo to `PAYMENTS_MODE=stripe`.
3. Run a destructive migration (drop, rename, type change) or
   `npm run db:reset` / `db:seed` against any Railway database.
   `db:reset` wipes all data.
4. Point local tools, tests or the smoke script at a Railway database or
   use production credentials on a laptop.
5. Change `TYMO_FEE_BPS` or a facility's `platform_fee_bps` in
   production.
6. Change the live webhook endpoint or its event list in Stripe.
7. Refund, cancel or capture real payments, or delete or reject a
   connected account, from Tymo's platform Dashboard.
8. Set `TYMO_DEMO` or `TYMO_SEED_DEMO` on a deployment that serves a
   real facility.

## Deploy branch

Each Railway service deploys from the Git branch configured in its own
service settings (**Settings → Source**), watching the paths listed in
[docs/DEPLOY.md](../DEPLOY.md). This work lives on
`payments-stripe-connect`; merging it into a watched branch deploys it.
Check which branch each service watches before merging, and deploy
tymo-services first.
