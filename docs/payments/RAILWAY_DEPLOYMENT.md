# Railway deployment for payments

What each Railway service needs for payments, how the new migration is
applied, how to keep local, staging and production apart, and what must
never be done without explicit authorization. General Railway setup
(build commands, Railpack, readiness paths, service names) is in
[docs/DEPLOY.md](../DEPLOY.md).

> **Status (2026-11-30).** Updated for the company API (branch
> `tymo-backend-api`): Stripe keys and payment settings live only on the
> Tymo project's `tymo-services`. **No deployment with Stripe test keys
> has been made yet**, so the staging and production steps below are
> instructions, not a record of something already done.

## Three environments

| | Local | Railway staging | Railway production |
| --- | --- | --- | --- |
| Purpose | Development on a laptop | Team testing with Stripe **test** mode | Real facilities, real money |
| `PAYMENTS_MODE` | unset or `fake` | `stripe` | `stripe` |
| Stripe keys | none (or your own `sk_test_` for the CLI) | `sk_test_`, `pk_test_` from the Tymo sandbox | `sk_live_`, `pk_live_` |
| `TYMO_ALLOW_LIVE_PAYMENTS` | unset | **unset** | `1` |
| Webhook secret | from `stripe listen` | the sandbox endpoint's `whsec_` | the **live** endpoint's own `whsec_` |
| Database | embedded PGlite | the Tymo project's `booking-db-staging` | the Tymo project's `booking-db-production`, never shared |
| `TYMO_FEE_BPS` | unset (dev default 200) | `200` or the rate under test | set deliberately (production default is 0) |
| Demo flags | n/a | `TYMO_DEMO` and `TYMO_SEED_DEMO` allowed | **never** set |

The public demo (the facility proposal and the Redbud sample) is a fourth
case: it runs `PAYMENTS_MODE=fake` with no Stripe keys, and stays that way.
Railway services run with `NODE_ENV=production`, and in production the
app **refuses fake payments that weren't chosen on purpose**: a service
needs `PAYMENTS_MODE=fake` or one of the demo flags (`TYMO_DEMO`,
`TYMO_SEED_DEMO`, `TYMO_PUBLIC_PREVIEW`), otherwise any payment step fails
with "Payments are not configured" (`PaymentsNotConfiguredError`). This check runs in
`tymo-services`, so only its variables count: a demo flag on a company
app no longer allows fake payments. Set `PAYMENTS_MODE` explicitly on
`tymo-services` anyway, so nobody has to remember which flag allows what. On the demo, Tymo's fee shows as 0%
unless `TYMO_FEE_BPS` is set there.

Staging is the `staging` environment of the **Tymo** project, with its own
`booking-db` and variables. Company apps in their own projects use the
`tymo-services` of the same environment name. Never point staging at
production's database or production at staging's Stripe sandbox.

### Staging

| Service | Project | What is special on staging |
| --- | --- | --- |
| `tymo-services` | Tymo | https://tymo-services-staging-da23e342.up.railway.app; webhook at `/api/stripe/webhook`; the only service with Stripe keys |
| `booking-db-staging` | Tymo | Private Postgres with its own data (copied from the earlier staging database, ids kept) |
| `advance-web` (company web) | Advance Soccer Complex | https://advance-web-staging.up.railway.app. No `TYMO_PUBLIC_PREVIEW` (checkout on); `TYMO_DEMO=1` so `/` opens the Redbud demo; health check `/facility/redbud` |
| `redbud-staff` (company services) | Advance Soccer Complex | https://redbud-staff-staging.up.railway.app. One-tap demo sign-in: anyone with the link can act as the fictional owner, so share it only with the team |

The cutover in [DEPLOY.md](../DEPLOY.md) is done in staging and production (2026-12-01).

Staging `tymo-services` runs `TYMO_FEE_BPS=200` and `PAYMENTS_MODE=fake`
**until the Stripe test keys are added**. To switch staging to Stripe
test mode, set on staging `tymo-services` only: `STRIPE_SECRET_KEY`,
`NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (inlined at build time, so the
deploy must rebuild), `STRIPE_WEBHOOK_SECRET` and `PAYMENTS_MODE=stripe`.
Paste each secret with `railway variable set <NAME> --stdin`. Then connect
payouts from the staff app's Settings before taking any payment: the
seeded demo facility carries a placeholder `acct_fake_` id that
onboarding replaces with a real test account.

## Variables by service

Service names are in [docs/DEPLOY.md](../DEPLOY.md), which also has the
full variable table. "Company web" is the renter-facing site, "company
services" the staff app. Both run in the company's own Railway project
and reach payments only through the company API.

| Variable | tymo-services | company web | company services | Notes |
| --- | :---: | :---: | :---: | --- |
| `DATABASE_URL` | ✓ | | | `${{booking-db-<env>.DATABASE_URL}}`; role must be able to `SET ROLE tymo_app` |
| `PAYMENTS_MODE` | ✓ | | | `stripe` or `fake`. Always set it: in production, an unset value with no Stripe key and no demo flag stops payments |
| `STRIPE_SECRET_KEY` | ✓ | | | Secret; server only |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | ✓ | | | Inlined at **build** time; redeploy with a rebuild after changing it. Browsers get it, with the facility's connected account id, from `FacilityPublic.payments` through the company API |
| `STRIPE_WEBHOOK_SECRET` | ✓ | | | Secret; comma-separate to accept two during a rotation |
| `TYMO_ALLOW_LIVE_PAYMENTS` | prod only | | | `1` only in production, and not before PRODUCTION_READINESS is done; without it a live key is refused |
| `TYMO_FEE_BPS` | ✓ | | | Fees are computed only here |
| `SESSION_SECRET` | ✓ | ✓ | | Secret. Required in production: the company web checkout cookies refuse to work without it |
| `CRON_SECRET` | ✓ | | | Protects `/api/cron/tick` (sweep, expiry, reconciliation) |
| `TYMO_INTERNAL_CRON` | ✓ | | | `1` on exactly one tymo-services per environment runs the sweep every minute |
| `TYMO_API_CLIENTS` | ✓ | | | Company credentials (hashes, app kind, tenants, app URL). Each entry's `url` is where Checkout success/cancel, Billing Portal return, Connect onboarding return and the wallet domain point for that tenant |
| `TYMO_API_URL`, `TYMO_API_KEY` | | ✓ | ✓ | Public HTTPS URL of tymo-services, and this app's own key |
| `COMPANY_WEB_URL`, `COMPANY_SERVICES_URL` | ✓ | | | Fallbacks when a tenant has no `TYMO_API_CLIENTS` entry for that app |
| `TYMO_SERVICES_URL` | ✓ | | | Its own public URL |
| `RESEND_API_KEY`, `EMAIL_FROM` | ✓ | | | Email delivery |
| `TYMO_SEED_DEMO` | fresh demo database only | | | Never for a real facility. Also allows fake payments in production |
| `TYMO_DEMO` | | staging | demo only | Never for a real facility |
| `STRIPE_SMOKE_ACCOUNT` | staging, or inline | | | For `npm run stripe:smoke` run inside the container |

**Public URLs needed for Stripe test mode on staging.**

1. **tymo-services** has a public domain: company apps in other projects
   call it, and Stripe reaches `/api/stripe/webhook`. `/admin` stays
   behind its sign-in, `/api/cron/tick` behind `CRON_SECRET` and
   `/api/company/v1/*` behind company credentials.
2. **company services** needs a public domain for the owner to return
   from Stripe onboarding. Staff routes stay behind staff sign-in.
3. **company web** needs its public HTTPS domain for Apple Pay / Google
   Pay (registered per connected account). Both URLs must match the
   apps' `TYMO_API_CLIENTS` entries.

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
2. Then deploy company services and company web. They have no database
   access; they only need tymo-services to be up.

## Webhook endpoint per environment

| Environment | Stripe mode | Endpoint URL | Secret goes to |
| --- | --- | --- | --- |
| Local | Sandbox via CLI | `localhost:3002/api/stripe/webhook` (forwarded by `stripe listen`) | `apps/tymo-services/.env.local` |
| Staging | Sandbox / test | `https://tymo-services-staging-da23e342.up.railway.app/api/stripe/webhook` | staging tymo-services `STRIPE_WEBHOOK_SECRET` |
| Production | Live | `https://tymo-services-production-217cece1.up.railway.app/api/stripe/webhook` | production tymo-services `STRIPE_WEBHOOK_SECRET` |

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
| Logs | No `StripeKeyError`, no `Payments are not configured`, no `SESSION_SECRET is not set`, no repeated `[stripe] … failed` or `[api] … failed`; company apps show no `Tymo services is unreachable` | Railway logs per service |

What the two configuration errors mean:

- `StripeKeyError`: the key is missing, isn't a secret key, or is a live
  key without `TYMO_ALLOW_LIVE_PAYMENTS=1`. The message never contains
  the key.
- `Payments are not configured` (`PaymentsNotConfiguredError`): a
  production tymo-services has no Stripe key and wasn't marked as a demo.
  Set `PAYMENTS_MODE=stripe` plus the key, or `PAYMENTS_MODE=fake` for a
  demo, on tymo-services.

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
2. Put a Stripe key, `DATABASE_URL` or any other platform secret on a
   company app. Those live only on tymo-services.
3. Switch the public demo (production tymo-services) to `PAYMENTS_MODE=stripe`.
4. Run a destructive migration (drop, rename, type change) or
   `npm run db:reset` / `db:seed` / `copy-tables.cjs import --replace`
   against any Railway database. Each of them wipes or overwrites data.
5. Point local tools, tests or the smoke script at a Railway database or
   use production credentials on a laptop.
6. Change `TYMO_FEE_BPS` or a facility's `platform_fee_bps` in
   production.
7. Change the live webhook endpoint or its event list in Stripe.
8. Refund, cancel or capture real payments, or delete or reject a
   connected account, from Tymo's platform Dashboard.
9. Set `TYMO_DEMO` or `TYMO_SEED_DEMO` on a deployment that serves a
   real facility.

## Deploy branch

Each Railway service deploys from the Git branch configured in its own
service settings (**Settings → Source**), watching the paths listed in
[docs/DEPLOY.md](../DEPLOY.md). Check which branch each service watches
before merging, and deploy tymo-services first.
