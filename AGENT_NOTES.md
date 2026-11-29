# Tymo handoff

- Richard's merged marketing design and the first-party quote form live in `apps/tymo-web`. The Railway **Tymo** project runs the site and its dedicated private Postgres. Use the operator command in `docs/DEPLOY.md` to review inquiries.
- The "Book a demo" company intake (`/company-intake.html`) posts to the site's own `POST /api/intake`, not Formspree. Intakes and quotes share `tymo_quote_requests` (`kind`), the request emails and `/admin`.
- The Railway **Advance Soccer Complex** project runs the Tymo facility proposal. The company web service loads the prospect profile from `TYMO_FACILITY_PROFILE`. Local `/facility/redbud` and `/book/redbud` use the fictional tenant.
- Keep `TYMO_PUBLIC_PREVIEW=1` on the hosted proposal. The sample shows prices and availability with checkout disabled. Real inquiries and bookings go to the facility's official links. Platform, demo staff and Postgres stay private.
- `tymo-services` applies migrations and optionally seeds before listening. Keep database work in the explicit `db:prepare` command or service startup so dependency installation works without database access.
- See `docs/DEPLOY.md` for Railway configuration and `docs/MARKETING.md` for the site roadmap.

## Payments (branch `payments-stripe-connect`)

- Docs: `docs/payments/README.md` indexes architecture, Stripe setup, testing, Railway, security audit, production readiness and business decisions. Accuracy pass done 2026-11-28 against the integrated code.
- Verified 2026-11-28: typecheck, lint, 458 Vitest tests, the three booking app builds, and fake-mode browser checks (memberships, refunds, dashboard numbers, staff limits). **Not run:** `npm run stripe:smoke` or anything against Stripe test mode (no keys). Per-scenario status: `docs/payments/PAYMENT_TESTING.md`.
- Design: Stripe Connect direct charges on each facility's Accounts v2 account (full Dashboard, facility pays Stripe fees, Stripe carries losses). Bookings hold then capture on approval; memberships are Stripe Billing subscriptions via hosted Checkout and Billing Portal; Tymo's fee is `application_fee_amount` / `application_fee_percent`.
- Contracts are in commit f0ba40e (implementation in the four commits after it): additive migration `0001_payments`, `PaymentProvider` in `packages/platform/src/payments/types.ts`, `applyPaymentEvents` in `sync.ts`, `permissions.ts`, DTOs in `packages/shared/src/payments.ts`.
- Stripe is the source of truth. The ledger tables are written by the booking engine (immediate), webhooks (re-fetched, exactly once per event id) and `reconcileTenant` (hourly and "Sync with Stripe").
- The public demo stays `PAYMENTS_MODE=fake`. Production refuses fake payments unless `PAYMENTS_MODE=fake` or a demo flag is set (`PaymentsNotConfiguredError`), so set `PAYMENTS_MODE` explicitly on every Railway booking service. Stripe test mode needs a separate staging deployment with a public tymo-services URL for `/api/stripe/webhook`. Live keys are refused unless `TYMO_ALLOW_LIVE_PAYMENTS=1`; production `TYMO_FEE_BPS` defaults to 0.
- Open before the first paying facility: TYMO LLC live activation (EIN), founder decisions in `docs/payments/BUSINESS_DECISIONS.md`, a staging run of the smoke script and `docs/payments/PAYMENT_TESTING.md` part B. Small test gaps: production `SESSION_SECRET` check, raw-SQL RLS test on the payment tables (`docs/payments/SECURITY_AUDIT.md` R12).
