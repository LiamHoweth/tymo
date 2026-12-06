# Deploying Tymo

The deployment uses two Railway projects in Erjon's workspace. **Tymo**
hosts the marketing site, its company and quote intake, and its private
lead database. **Advance Soccer Complex** hosts the public facility
proposal and Redbud sample booking flow, with its own private staff app,
platform and Postgres.

| Railway service | Source root | Build | Start | Readiness |
| --- | --- | --- | --- | --- |
| `tymo` | `/` | `node --check apps/tymo-web/scripts/serve.mjs` | `npm run start -w @tymo/tymo-web` | `/api/health` |
| `tymo-services` | `/` | `npm run build -w @tymo/tymo-services` | `npm run start -w @tymo/tymo-services` | `/api/health` |
| `advance-web` | `/` | `npm run build -w @tymo/company-web` | `npm run start -w @tymo/company-web` | The configured proposal route (`/facility/advance`) |
| `redbud-staff` | `/` | `npm run build -w @tymo/company-services` | `npm run start -w @tymo/company-services` | `/staff/login` |

Use Railpack with Node 24 (`RAILPACK_NODE_VERSION=24`). The three workspace
apps install with `npm ci` (`RAILPACK_NODE_NPM_INSTALL=npm ci`). Keep
`RAILPACK_PRUNE_DEPS=false` on `tymo-services` because its start command
uses `tsx` to run `db:prepare`. Start it first on a fresh database so the
other apps have a migrated schema and seeded demo data. For Git deploys,
each Next service watches its own app, `packages/`, and the root package
manifests and TypeScript config. The marketing service watches `apps/tymo-web/`
and the root package manifests. It installs with
`npm ci --workspace @tymo/tymo-web --include-workspace-root=false --omit=dev`
and uses `RAILPACK_PRUNE_DEPS=false` because the install is already scoped.

## Variables

Set on the three booking workspace apps unless noted. Store secret values
in Railway variables. `.env.example` lists their names for local development.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}`, using private networking and a role that can `SET ROLE tymo_app` |
| `TYMO_LEADS_DATABASE_URL` | Marketing service only. Use `${{Postgres.DATABASE_URL}}` in the **Tymo** project |
| `PORT` | `8080` for all four web services, also the public domain's target port |
| `COMPANY_WEB_URL` | Public URL of the company website (booking links) |
| `COMPANY_SERVICES_URL` | Company services base URL, currently `http://redbud-staff.railway.internal:8080` |
| `TYMO_SERVICES_URL` | Core platform base URL, currently `http://tymo-services.railway.internal:8080` |
| `TYMO_WEB_URL` | Public URL of the Tymo website |
| `NEXT_PUBLIC_TYMO_WEB_URL` | Company website only, at build time: "Bookings by Tymo" footer link |
| `SESSION_SECRET` | Company website, Tymo services and the marketing service. Generate a private random value for signing checkout state and the admin console cookies |
| `CRON_SECRET` | Tymo services only. Generate a private random value to protect `/api/cron/tick` |
| `TYMO_REQUEST_COPY_TO` | Company website. Comma-separated inboxes that get a copy of every new booking request, with a link to the admin console (`TYMO_SERVICES_URL` must be its public URL). Delivery needs `RESEND_API_KEY` |
| `TYMO_ADMIN_USER`, `TYMO_ADMIN_PASSWORD` | Tymo services and the marketing service. Sign-in for each read-only admin console at `/admin` (booking requests on Tymo services, website quote requests on the marketing site). Required in production along with `SESSION_SECRET`; otherwise admin sign-in is off |
| `TYMO_INTERNAL_CRON=1` | Tymo services, single instance: run the sweep every minute in-process |
| `PAYMENTS_MODE`, `STRIPE_SECRET_KEY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `TYMO_FEE_BPS`, `TYMO_ALLOW_LIVE_PAYMENTS` | Payments. Set `PAYMENTS_MODE` explicitly on every booking service: in production, fake payments run only with `PAYMENTS_MODE=fake` or a demo flag (`TYMO_DEMO`, `TYMO_SEED_DEMO`, `TYMO_PUBLIC_PREVIEW`), otherwise payments stop with "Payments are not configured". Which service needs which: [docs/payments/RAILWAY_DEPLOYMENT.md](payments/RAILWAY_DEPLOYMENT.md#variables-by-service). `TYMO_FEE_BPS` defaults to 0 in production; `TYMO_ALLOW_LIVE_PAYMENTS=1` only in production |
| `RESEND_API_KEY`, `EMAIL_FROM` | Email delivery (outbox only when unset). The marketing service needs both to send request emails; `EMAIL_FROM` must be on a domain verified in Resend |
| `TYMO_QUOTE_NOTIFY_TO` | Marketing service only. Comma-separated inboxes that get one clean email per new website request, with replies going to the requester |
| `CLARITY_PROJECT_ID` | Marketing service only. Microsoft Clarity project id (Clarity → Settings → Overview); adds session recording to the public pages, never `/admin`. Unset means no recording. Not a secret |
| `TYMO_SEED_DEMO=1` | Tymo services, demo only: seed Redbud into an empty database |
| `TYMO_DEMO=1` | Private demo staff service only: one-tap sign-in to fictional accounts |
| `TYMO_PUBLIC_PREVIEW=1` | Company website only. Keep sample fields, prices and availability visible and disable checkout |
| `TYMO_FACILITY_PROFILE` | Company website only. Runtime JSON that defines the separate proposal landing and links to the actual facility's current site and rental portal |

Use `PAYMENTS_MODE=fake` throughout the booking demo and keep Stripe and
Resend keys unset. Enable public domains on the marketing and facility web
services. Keep demo staff, platform services and both databases private.
A real facility needs its own configuration with `TYMO_DEMO` and
`TYMO_SEED_DEMO` unset.

### Review website requests

The marketing site uses `NODE_ENV=production` and initializes its request
table at startup. Two forms save to it in the **Tymo** project's database:
the company intake ("Book a demo" on `/company-intake.html`, posted to
`POST /api/intake`; it replaced the former Formspree form) and the older
quote form (`POST /api/quote`). Each row's `kind` is `company_intake` or
`quote`, and the site confirms receipt either way. Startup adds the intake
columns without touching existing rows. Operators with Railway SSH access
can review the most recent requests from the `tymo` service shell.

```bash
npm run quotes:list -w @tymo/tymo-web -- 20
```

Signed-in staff can also read them in a browser at `/admin` on the
marketing site: a read-only list of the newest 200 requests (times in
Central) with a page per request. Set `TYMO_ADMIN_USER`,
`TYMO_ADMIN_PASSWORD` and a private random `SESSION_SECRET` on the `tymo`
service. Production admin sign-in stays off until all three are set; the
`admin1` / `admin1` sign-in only exists outside production. Changing the
password or secret signs everyone out.

Each new request is also emailed to the inboxes in `TYMO_QUOTE_NOTIFY_TO`,
with a link to `/admin`. A demo request email ("New demo request:
<business>") lists the name, business, email, website and received time,
then each written answer under its question. A quote email lists the name,
business, type, email, phone and notes. Replying answers the requester
directly. Sending needs `RESEND_API_KEY` and `EMAIL_FROM` on the `tymo`
service; without them the request is still saved, the admin page shows why
it wasn't emailed, and the service logs that request emails are off. A
retried form is never emailed twice, and a failed email never fails the
request.

Only share request records with authorized staff. Keep personal information
out of issues, logs, fixtures and public analytics. Review and reply from
the approved business inbox while requests are handled manually.

### Facility proposal profile

Add the profile to `advance-web` with `TYMO_PUBLIC_PREVIEW=1`. The project's
public root then redirects to `/facility/<slug>`. The profile is separate
from booking data, and its links are for the prospect's current website
and rental portal. For example:

```json
{
  "slug": "example-complex",
  "name": "Example Soccer Complex",
  "location": "Example City, OK",
  "description": "Outdoor and indoor spaces for soccer.",
  "officialSiteUrl": "https://example.com/",
  "officialBookingUrl": "https://example.com/rentals",
  "address": "Example City, OK",
  "highlights": [{ "title": "Indoor turf", "description": "A covered practice space." }]
}
```

The booking URL, address, and highlights are optional. Use HTTPS links and
a slug other than `redbud`, which is reserved for the fictional demo. Set
the `advance-web` readiness path to the profile's `/facility/<slug>` route.

## Deployment checks

Use `railway status` and `railway deployment list` with the explicit project
and service. Check the deployed commit and the configured readiness path.
Follow the proposal's sample booking link to `/book/redbud` and verify that
sample availability opens in preview mode. Check the official rental link
against the facility's public website. For workflow changes, exercise full
fake checkout and staff approval locally with `npm run dev`. For the website
request flow, verify `/api/health`, submit an authorized synthetic demo
request from `/company-intake.html`, confirm the exact saved record through
the operator workflow, and remove that test record afterward.

## Switching on Stripe test mode

The full guides live in [docs/payments/](payments/README.md):
[STRIPE_SETUP.md](payments/STRIPE_SETUP.md) (Stripe Dashboard steps),
[RAILWAY_DEPLOYMENT.md](payments/RAILWAY_DEPLOYMENT.md) (variables per
service, migration, environments, rollback) and
[PAYMENT_TESTING.md](payments/PAYMENT_TESTING.md) (team test session).

Do these in your own Stripe and hosting dashboards (keys stay out of chat
and out of this repo). Use a separate staging deployment with its own
database, authorized staff access and a public tymo-services domain for
the webhook. The public preview stays in fake mode. As of 2026-11-28 the
code passes its automated tests but hasn't been run against Stripe test
mode yet; this section is the plan for doing that.

1. **Stripe sandbox:** open Connect and finish the platform setup
   (facility pays Stripe fees, Stripe carries losses, full Dashboard).
2. **Keys:** Developers > API keys: the test publishable key (`pk_test_...`)
   and test secret key (`sk_test_...`). Live keys are refused unless
   `TYMO_ALLOW_LIVE_PAYMENTS=1`; never set that outside production.
3. **Webhook:** Developers > Webhooks > Add endpoint
   `<public tymo-services URL>/api/stripe/webhook`, listening to **events
   on connected accounts**, with every event in `STRIPE_WEBHOOK_EVENTS`
   (`packages/platform/src/payments/stripe-events.ts`). Copy the signing
   secret.
4. **Variables:** set `PAYMENTS_MODE=stripe` and `STRIPE_SECRET_KEY` on
   Tymo services, company website and company services;
   `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` on the company website (build
   time); `STRIPE_WEBHOOK_SECRET` on Tymo services; the same
   `TYMO_FEE_BPS` on all three. Deploy Tymo services first (it applies
   the additive `0001_payments` migration), then the others.
5. **Connect a facility:** sign in to company services as the owner, open
   Settings, tap **Connect payouts** and finish Stripe's test onboarding
   (company services must be reachable from the owner's browser for the
   return link).
6. **Try it:** book with `4242 4242 4242 4242`, approve it as staff, and
   find the payment and Tymo's application fee in Stripe's test dashboard
   and on the owner's **Payments** page. Then run part B of the team test
   session in [PAYMENT_TESTING.md](payments/PAYMENT_TESTING.md).

## Email

Set `RESEND_API_KEY` and `EMAIL_FROM` (a verified sending domain). Without
them, emails are written to the `email_outbox` table only, and staff
sign-in links can't reach anyone outside demo mode.
