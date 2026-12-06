# Tymo v1 architecture and build rules

Tymo v1 carries one booking end to end: a renter requests a field on the
facility's branded page, the card is **held** (not charged), staff approve
from a phone, the hold is **captured**, and Stripe pays the facility, minus
Tymo's application fee. Facilities can also sell recurring memberships.

## Stack

| Layer | Choice |
| --- | --- |
| Apps | Next.js 16 (App Router, React 19, server actions), TypeScript and npm workspaces. The Tymo website uses HTML/CSS/JS and a Node HTTP server. |
| Styling | Tailwind CSS v4 + CSS variables (`packages/ui/src/theme.css`) |
| Database | PostgreSQL via Drizzle ORM. Local dev and tests use embedded PGlite (no Docker) |
| Payments | Stripe Connect, direct charges, `capture_method=manual`, application fee; Stripe Billing (Checkout + Billing Portal) for memberships |
| Dates | Luxon, facility time zone (`tenants.time_zone`) |
| Email | Outbox table + Resend when `RESEND_API_KEY` is set |
| Tests | Vitest (`npm test`), PGlite-backed integration tests |

## Module map and ownership

Four apps, split by audience: Tymo's website and services, and each
company's (facility's) website and services. Logic lives in packages.

| Path | What it is |
| --- | --- |
| `apps/tymo-web/` | Marketing, demo booking on Google Calendar and Meet (`/api/meetings`), legacy company intake (`POST /api/intake`) and quote intake (`POST /api/quote`) with its own private Postgres database |
| `apps/tymo-services/` | The booking backend: company API (`/api/company/v1/<op>`), readiness (`/api/health`), Stripe webhook (`/api/stripe/webhook`), sweep (`/api/cron/tick` + optional in-process scheduler), admin console, email outbox |
| `apps/company-web/` | Facility landing (`/facility/[slug]`), renter booking flow and private booking pages (`/book/[slug]`), over the company API |
| `apps/company-services/` | Staff app (`/staff`), staff sign-in, owner Stripe Connect onboarding (`/api/stripe/connect/*`), over the company API |
| `packages/db/src/schema.ts` | The schema: the contract every module codes against |
| `packages/db/src/index.ts` | `getDb`, `withTenant`, `withSystem` |
| `packages/db/drizzle/` | Migrations (generated + hand-written SQL in `custom/`) |
| `packages/company/src/public.ts` | Customer-facing engine API |
| `packages/company/src/staff.ts` | Staff engine API |
| `packages/company/src/jobs.ts` | Sweeper: holds, expiry, reminders, completion, recurring blocks |
| `packages/company/src/seed.ts` + `scripts/` | Demo seed data, dev database server, reset and prepare scripts |
| `packages/company/src/finance.ts` | Staff finance API: dashboard, transactions, refunds, CSV export, payouts, disputes, Stripe sync |
| `packages/company/src/memberships.ts` | Membership plans, members, public join and member page |
| `packages/platform/src/payments/` | `PaymentProvider` interface, fake and Stripe providers, fees, Connect, webhook events, ledger sync, reconciliation (see [docs/payments](payments/PAYMENT_ARCHITECTURE.md#module-map)) |
| `packages/platform/src/auth/permissions.ts` | Financial permission matrix (owner vs staff) |
| `packages/platform/src/email/` | `notify()` + templates + outbox delivery |
| `packages/platform/src/auth/` | Staff magic-link sign-in and sessions |
| `packages/shared/src/` | DTOs (`types.ts`), formatting, server config (`env.ts`) |
| `packages/ui/src/` | Design-system primitives and `theme.css` tokens |

Dependency direction: apps → `company` → `platform` → `db` → (nothing);
`ui` and `shared` are used by everything. Apps never import each other.

The marketing server manages its quote table at startup. Quote records
live in the Tymo Railway project, separate from tenant data, and authorized
operators read them through the service shell.

**URLs.** Each app has its own base URL (`COMPANY_WEB_URL`,
`COMPANY_SERVICES_URL`, `TYMO_SERVICES_URL`, `TYMO_WEB_URL`; local
defaults ports 3000, 3001, 3002, 3003). Booking links in emails use the
company website; sign-in, staff and Stripe return links use company
services. In a deployment, each tenant's company URLs come from its
`TYMO_API_CLIENTS` entries (`companyUrls(slug)`); `COMPANY_WEB_URL` and
`COMPANY_SERVICES_URL` are fallbacks.

## Company API

Company apps run in each company's own Railway project with no database
URL and no provider secrets. They call Tymo services at
`POST /api/company/v1/<op>` with `Authorization: Bearer <TYMO_API_KEY>`
(`packages/platform/src/api/client.ts`). The route is transport only;
policy is `handleCompanyApi` in `packages/company/src/api-server.ts`.

**Operations.** Only ops in `API_OPS` (`packages/platform/src/api/ops.ts`)
exist. Each has an app (`web`, `staff` or `any`) and a kind that says
where the tenant comes from:

| Kind | Tenant comes from |
| --- | --- |
| `slug` | `args[0]`, the facility slug (renter booking and public membership ops) |
| `staff` | The staff session token in `x-tymo-staff-session`. The client's ctx is never sent or trusted. Some ops also need the owner role |
| `session` | The fake checkout session's tenant, looked up on the server |
| `auth` | The credential's own tenants (staff sign-in links, demo sign-in) |
| `client` | No tenant; rate limits are keyed by the credential id |

**Credentials.** One per company app per environment:
`tymo_<id>_<secret>`. Tymo services keeps only its sha256 in
`TYMO_API_CLIENTS` (`packages/shared/src/company-clients.ts`), with the app
kind, the tenant slugs it covers, the app's public URL and a `demo` flag
(needed for one-tap demo sign-in). A call is refused unless the key
matches (constant-time compare), the op belongs to that app kind, and the
tenant is one the credential covers. Removing an entry revokes it.
`packages/platform/scripts/issue-company-key.mjs` issues and rotates keys
without printing them. Development without `TYMO_API_CLIENTS` accepts one
local key for every app and tenant; production never does.

**Staff sessions** live in Tymo services. The staff app only keeps the raw
session token in its own httpOnly cookie
(`@tymo/platform/auth/remote`).

**Remote stubs.** `@tymo/company/remote/*` and
`@tymo/platform/security/rate-limit-remote` keep the engine's function
signatures, so company app call sites look the same as before. ESLint
(`eslint.config.mjs`) forbids runtime imports of `@tymo/db`,
`@tymo/platform/auth`, `@tymo/platform/payments`, `@tymo/platform/email`,
the local rate limiter and any non-remote `@tymo/company` module in
`apps/company-web` and `apps/company-services`. Type-only imports are
allowed.

Errors come back as `{ ok: false, error: { code } }` with codes
`unauthorized`, `forbidden`, `unknown_op`, `bad_request`, `signed_out`,
`owner_only`, `permission` and `internal`
(`packages/platform/src/api/wire.ts`). Dates travel as `{"$date": ...}`.

**Local database.** `npm run dev` serves one embedded PGlite over the
Postgres protocol on 127.0.0.1:5433 (`packages/company/scripts/dev-db.ts`);
Tymo services connects to it, and the company apps reach it through the
company API with the local development key. Its multiplexer queues other clients while one is
in a transaction, so tenant settings never leak between apps. Tests use
in-memory PGlite directly.

## Booking rules (from the v1 spec; these are final)

**Spaces and units.** Customers book *resources* (N1, N1A). Each resource
occupies one or more indivisible *units* (N1 = N1-a + N1-b; N1A = N1-a).
Two reservations conflict only when they share a unit and overlap in time.
`parentId` is for display grouping only.

**Double booking is impossible at the database level.** Every hold,
booking and block occurrence writes one `unit_occupancy` row per unit,
guarded by:

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE unit_occupancy ADD CONSTRAINT unit_occupancy_no_overlap
  EXCLUDE USING gist (tenant_id WITH =, unit_id WITH =, during WITH &&);
```

A booking's unit rows insert in one transaction. Rows are deleted when a
booking leaves a slot-holding state. Expired holds are purged inside the
inserting transaction and by the sweeper. A conflict surfaces as SQLSTATE
`23P01`.

**States.** `checking_out` (10-minute soft hold) -> `requested` (card
authorized, slot held) -> `approved` (captured) -> `completed`. From
`requested`: `declined`, `expired`, `payment_failed`, `cancelled_by_customer`.
From `approved`: `cancelled_by_customer`, `cancelled_by_facility`.
`checking_out` -> `abandoned` on timeout. Refunds are `payment_status`
(`refunded` / `partially_refunded`), shown to people as "Refunded".

| Booking state | Customer sees |
| --- | --- |
| requested | Requested |
| approved, completed | Booked |
| declined, payment_failed | Not booked |
| expired | Expired |
| cancelled_* | Cancelled (plus "Refunded $X" when money went back) |

**Payment failed has no retry.** If capture fails at approval, the booking
becomes `payment_failed`, the slot reopens, and the customer gets "Not
booked: card didn't go through" with a link to book again.

**Approval deadline** = earliest of: request + `approval_window_minutes`
(48 h), start - `approval_cutoff_before_start_minutes` (2 h), Stripe
`capture_before` - 1 h, and request + `approval_window_cap_minutes` (96 h).
At the deadline the request expires and the hold is released. Staff
reminders at 24 h and 2 h left, once each.

**Defaults** (per facility, `tenants` columns): 60-day booking window, 24 h
lead time, 30-minute slots, 1 h min / 4 h max, 10-minute checkout hold,
free cancellation until 48 h before start (then "call the front desk").
If a booking is requested inside the cancellation cutoff, its page says it
can't be cancelled online.

**Pending requests block the slot** until decided or expired.

**Blocks never cancel anything.** A block that overlaps a Requested or
Approved booking is refused for those dates. One-time blocks and closures
can't be saved until staff resolve each listed booking. Weekly blocks offer
"Save the other N dates" (conflicting dates go into `skip_dates`). Checkout
holds in the way are removed (holds yield to staff). Block labels are
staff-only; customers see "Not available", or "Closed" with a customer-safe
reason for closures.

**Roles.** Staff: approve, decline, blocks, notes, cancel with a FULL
refund. Owner only: partial or no refund, prices, hours, rules, payouts,
staff invites.

**Undo on approve** is client-side: the app waits 5 seconds before sending
the approval; closing the app in that window cancels it.

**Time.** Store UTC (`timestamptz`); rules and display use the facility's
zone. Show "CT"-style short zone labels. Generate slots per local date
with Luxon so DST days (Mar 14 2027: 2-3 AM missing; Nov 7 2027: 1-2 AM
twice) are right; price by elapsed minutes.

**Tenant isolation.** Every tenant-owned table has `tenant_id NOT NULL`.
RLS is enabled and forced for role `tymo_app` with policy
`tenant_id = current_setting('app.tenant_id', true)::uuid`. `withTenant()`
runs `SET LOCAL ROLE tymo_app` and sets `app.tenant_id`. Tables without
RLS (always filtered in code): `tenants`, `users`, `staff_sessions`,
`magic_links`, `stripe_events`, and `rate_limit_buckets` (no tenant).
The payment ledger and membership tables have RLS like every other
tenant table. Audit log is insert/select only for `tymo_app`.

**Links.** Customer private link `/book/[slug]/b/[publicToken]` works
until 30 days after the booking ends. Staff sign-in links: 15 minutes, one
use. Staff sessions: 30 days.

## Payments

Full documentation: [docs/payments/](payments/README.md). Start with
[PAYMENT_ARCHITECTURE.md](payments/PAYMENT_ARCHITECTURE.md).

Direct charges on the facility's connected account (Stripe Connect,
Accounts v2, full Dashboard, the facility pays Stripe's fees, Stripe
carries negative-balance losses). Tymo takes an application fee: percent
from `tenants.platform_fee_bps`, else `TYMO_FEE_BPS`, else 2% in
development and 0 in production; plus an optional fixed part
(`tenants.platform_fee_fixed_cents`) on bookings only.

**Bookings** (one-time):

1. `preparePayment` creates a PaymentIntent on the connected account with
   `capture_method=manual` and `application_fee_amount` (rounded half up).
   The browser confirms it with the Payment Element (3-D Secure, and Apple
   Pay / Google Pay once the domain is registered on that account).
2. `submitRequest` verifies status `requires_capture`, stores card brand,
   last 4 and `capture_before`, and moves the booking to `requested`.
3. Approve: capture. Decline / expire / abandon: cancel (free).
4. Refunds come from the facility's balance; Tymo returns its fee in
   proportion (`refund_application_fee=true`).

**Memberships** (recurring): facility plans (`membership_plans`), sold
through Stripe-hosted Checkout in subscription mode on the facility's
account with `application_fee_percent`; members manage cards, invoices
and cancel-at-period-end in the Stripe Billing Portal. A membership is
active only from verified Stripe state (webhook or a server-side read of
the Checkout Session), never from a browser redirect.

**Ledger.** `payment_transactions`, `payment_refunds`, `payment_disputes`
and `payouts` are Tymo's copy for reporting and tenant-scoped access;
Stripe is the source of truth. The booking engine writes immediately;
webhooks (`/api/stripe/webhook`, events on connected accounts, re-fetched
from Stripe, applied exactly once per event id) and reconciliation
(`reconcileTenant`, hourly and the owner's "Sync with Stripe") are
authoritative. Only Tymo-created payments are tracked.

**Financial roles** (`packages/platform/src/auth/permissions.ts`): owners
see the finance dashboard, export CSV, give partial refunds, sync, manage
payouts, plans and memberships. Staff can cancel bookings with a full
refund and view members.

Every Stripe mutation carries an idempotency key (`hold-<booking>`,
`capture-<booking>`, `cancel-<booking>`, `refund-<booking>-facility`, ...).
Live keys are refused unless `TYMO_ALLOW_LIVE_PAYMENTS=1`.

Without Stripe keys the fake provider (`packages/platform/src/payments/fake.ts`,
`fake-billing.ts`) simulates holds, captures, refunds, a hosted
membership checkout at `/pay/fake/<session>` and renewals; card
`4000 0000 0000 0002` declines, `4000 0027 6000 3184` asks for
authentication and `4000 0000 0000 0341` fails on renewal. In production
(`NODE_ENV=production`) fake payments run only when chosen on purpose
(`PAYMENTS_MODE=fake` or a demo flag); otherwise `getPaymentProvider`
throws `PaymentsNotConfiguredError` instead of faking a charge.

## Emails

Every email is a `NotifyEvent` in `packages/platform/src/email/notify.ts`. From name
= facility name, from address = `EMAIL_FROM`, reply-to = facility email.
Each customer email repeats field, date and time with the zone label and
the private link.

## Public repository hygiene

This repo is public. Never commit secrets or real customer data. Seed data
uses a fictional facility ("Redbud Soccer Complex"); do not use real
facility names, staff names or phone numbers in code, seeds or tests.
