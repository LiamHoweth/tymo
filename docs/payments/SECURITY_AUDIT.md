# Payments security audit

Threat model, controls, an endpoint-by-endpoint tenant and role audit,
findings, and open risks for Stripe Connect payments and memberships.

> **Status (2026-11-28).** Checked against the integrated code on
> `payments-stripe-connect`. The automated suite passed (36 files, 458
> tests). The lead checked the owner/staff permission split in a browser
> with fake payments. Nothing was run against real Stripe; controls that
> depend on Stripe's own behavior are marked "needs Stripe test mode".
> "Gap" means implemented but not covered by an automated test.

## Scope and assets

| Asset | Why it matters |
| --- | --- |
| Customer cards | Never touch Tymo. Card entry is Stripe's Payment Element, Checkout and Billing Portal (PCI scope stays with Stripe) |
| Facility money (holds, charges, refunds, payouts) | Moves on the facility's own Stripe account; Tymo can trigger captures and refunds through the API |
| Stripe secret key, webhook signing secrets | A leaked secret key can refund or capture on every connected facility |
| Ledger and member data (names, emails, phone, amounts) | Personal and financial data; must stay inside each facility |
| Tymo's application fee | Must be computed server-side, never from the browser |

## Threat model

| Threat | Example | Main controls |
| --- | --- | --- |
| Forged webhook | Attacker POSTs a fake `payment_intent.succeeded` | Signature check over the raw body; re-fetch from Stripe before applying |
| Replayed or duplicated webhook | Same event delivered twice, or replayed later | 5-minute timestamp tolerance; `stripe_events` claim per event id |
| Out-of-order webhook | Old `payment_intent.amount_capturable_updated` after `succeeded` | Snapshot guard (`stripe_synced_at`), no status regression |
| Cross-facility access | Facility A's owner reads B's transactions by id | RLS on every tenant table; `withTenant`; explicit tenant filters in system code |
| Privilege escalation inside a facility | Staff member exports CSV or gives a partial refund | Permission matrix checked server-side in every finance and membership function |
| Price tampering | Browser sends a lower amount | Amounts come from server-side prices and plans only |
| Double charge / double refund | Double tap, retry after timeout | Idempotency keys on every Stripe mutation; DB row locks |
| Double booking | Two renters hold the same slot | Postgres exclusion constraint (`23P01`) |
| Abuse of public endpoints | Bots start thousands of checkouts | DB-backed rate limits per client IP |
| Accidental live charges | Live key pasted into staging | Live keys refused without `TYMO_ALLOW_LIVE_PAYMENTS=1` |
| Unpaid bookings from a misconfigured server | Production service starts without a Stripe key and silently uses fake payments | Production refuses fake payments unless chosen on purpose |
| Secret leakage in logs or UI | Stripe error text or key shown to a customer | Friendly customer messages; one-line redacted logs |
| Membership activated without payment | Visitor opens the success URL directly | Active only from webhook or server-side Checkout Session read |
| CSV formula injection | Customer name `=HYPERLINK(...)` in an export | Export prefixes dangerous leading characters |
| Losses from fraud or disputes | Facility balance goes negative | `losses_collector: stripe` (Stripe carries it); facility responds to disputes |

## Control table

Test files: `booking-flow`, `isolation`, `finance`, `ledger`, `memberships`,
`membership-sync`, `payments-*` are in `packages/company/tests/`;
`stripe`, `stripe-events`, `stripe-client`, `webhook` are in
`packages/platform/src/payments/`; `route.test.ts` is
`apps/tymo-services/src/app/api/stripe/webhook/route.test.ts`.

| Control | Where implemented | How tested | Status |
| --- | --- | --- | --- |
| No card data in Tymo | Stripe Payment Element (`apps/company-web/src/components/booking/PaymentStep.tsx`), hosted Checkout and Portal | Code read: the fake test card number is only read when the provider is fake (`submitRequest`) | Done |
| Webhook signature over raw body, multiple secrets, 5-minute tolerance | `packages/platform/src/payments/webhook-verify.ts`; route reads the raw body | `webhook.test.ts` (8 `verifyStripeWebhook` tests); `route.test.ts` → "accepts the second of two configured secrets", "rejects a bad signature with a generic 400 and logs the reason server-side only" | Pass (automated). Real deliveries: needs Stripe test mode |
| Webhook body limit 1 MB, checked before verification | `apps/tymo-services/src/app/api/stripe/webhook/route.ts` | `route.test.ts` → "answers 413 for bodies over 1 MB without verifying them", "answers 413 from a declared Content-Length before reading" | Pass (automated) |
| Re-fetch object from Stripe before applying | `packages/platform/src/payments/stripe-events.ts` | `stripe-events.test.ts` → "payment_intent.* -> payment (observedAt = re-fetch time)", "rethrows network and server errors so Stripe redelivers" | Pass (automated, mocked Stripe) |
| Exactly once per event, all-or-nothing | `packages/platform/src/payments/sync.ts` (`claimEvent` in the same transaction) | `ledger.test.ts` → "applies a duplicate delivery once"; `membership-sync.test.ts` → "duplicate event ids apply once"; `route.test.ts` → "acknowledges a duplicate delivery", "answers 500 when processing fails so Stripe retries…" | Pass (automated) |
| Out-of-order safety | `isNewerSnapshot` in `sync.ts`/`ledger.ts`; no status regression, amounts only grow | `ledger.test.ts` → "never regresses a terminal state", "ignores an older snapshot that arrives after a newer one", "never moves a succeeded payment back, even on a newer snapshot"; `membership-sync.test.ts` → "an older snapshot never overwrites a newer one" | Pass (automated) |
| Only Tymo payments tracked | `stripe-events.ts` ignores charges without a PaymentIntent and platform-account events; `sync-ledger.ts` requires `metadata.booking_id` with a matching `metadata.tenant_id` (or a Tymo membership invoice) and ignores payments naming another facility | `ledger.test.ts` → "ignores payments that aren't Tymo's, other facilities' metadata and unknown accounts"; `payments-reconcile.test.ts` → "…ignores non-Tymo sales…"; `stripe-events.test.ts` → "ignores payment events on the platform account (no facility)" | Pass (automated) |
| Tenant from `event.account` only; metadata can't cross facilities | `tenantIdForAccount` in `sync.ts`; billing appliers check the membership belongs to that tenant | `membership-sync.test.ts` → "ignores a subscription whose metadata points at another facility's membership", "a checkout session can't take over another membership", "never links another facility's payment" | Pass (automated) |
| RLS on every tenant table (incl. new payment tables) | `packages/db/drizzle/custom/0001_occupancy_roles_rls.sql` (loops over all `tenant_id` tables on every migration) | `isolation.test.ts` raw-SQL check (booking tables); `payments-rls.test.ts` raw-SQL check on every payment table (reads and writes); engine-level isolation in `finance.test.ts`, `ledger.test.ts`, `memberships.test.ts` | Pass |
| Financial permission matrix enforced server-side | `packages/platform/src/auth/permissions.ts`; `requirePermission` / `can()` in every function of `packages/company/src/finance.ts` and `memberships.ts`; server actions and the export route check again | `permissions.test.ts`; `finance.test.ts` → "keeps staff out of money views and actions"; `memberships.test.ts` → staff tests | Pass (automated); Pass (browser, fake mode) |
| Server-side amounts | Booking price from rate bands; membership price from `membership_plans`; refund amounts parsed server-side in the payment's currency | `booking-flow.test.ts` → "staff can only refund in full; the owner can refund part"; `finance.test.ts` → "validates the amount and what can be refunded here"; `memberships.test.ts` → "validates plan input" | Pass (automated) |
| Idempotency keys on every Stripe mutation | See the key list below | `stripe.test.ts` (keys passed to Stripe, "creates the Product once (idempotent per plan)…"); `booking-flow.test.ts` → "6: approving twice captures once…"; `finance.test.ts` → "a lost response records nothing, and the retry refunds exactly once", "two refunds at once: one goes through" | Pass (automated) |
| Double booking impossible | Exclusion constraint `unit_occupancy_no_overlap` | `booking-flow.test.ts` → "4: the database itself rejects overlapping occupancy (SQLSTATE 23P01)" | Pass (automated) |
| Rate limiting (DB-backed, fixed window; fails open) | `packages/platform/src/security/rate-limit.ts`, limits listed below | `rate-limit.test.ts` (4 tests); `memberships.test.ts` → "rate limits checkout starts per client"; `finance.test.ts` → "limits refunds to 10 a minute per person"; `client-key.test.ts` | Pass (automated) |
| Live keys refused without opt-in; keys never echoed | `assertUsableStripeKey` and `redactSecrets` in `packages/platform/src/payments/stripe-client.ts` | `stripe-client.test.ts` → "Stripe key guard" (4 tests), "removes keys and webhook secrets from log text" | Pass (automated) |
| Production refuses fake payments unless chosen on purpose | `fakePaymentsBlockedReason` in `packages/shared/src/env.ts`; `getPaymentProvider` throws `PaymentsNotConfiguredError` (`packages/platform/src/payments/index.ts`) | `packages/shared/src/env.test.ts` → "fake payments guard" (4 tests) | Pass (automated) |
| `SESSION_SECRET` required in production for checkout cookies | `requireSessionSecret` in `packages/shared/src/env.ts`, used by `apps/company-web/src/app/book/[slug]/_lib/checkout-store.ts` | `packages/shared/src/env.test.ts` | Pass |
| Audit log of financial actions | `audit_log` (append-only for `tymo_app`: UPDATE/DELETE/TRUNCATE revoked). Actions: `booking.*`, `payment.refund`, `payment.refund_external` (made in Stripe), `payment.dispute`, `payment.reconcile`, `payment.export` (who, row count, cap reached, filters), `plan.create/update/archive`, `membership.create/cancel/resume/status/renewal_simulated` | `finance.test.ts` → "writes every export to the financial audit log", "refunds part, then the rest, recording who did it…"; `membership-sync.test.ts` → "maps status, period and cancellation, and audits status changes" | Pass (automated) |
| Friendly customer errors, raw errors in logs only | `logPaymentError` in the booking engine; membership checkout; Stripe.js error copy (`apps/company-web/src/components/booking/copy.ts`); webhook `logSafe` with `redactSecrets` | `payments-engine.test.ts` → "shows customers friendly copy, never the provider's message"; `memberships.test.ts` → "a provider error gives a friendly message and closes the unopened membership"; `card-errors.test.ts` → "never echoes a bank's raw decline text"; `route.test.ts` → "…logging one redacted line" | Pass (automated) |
| CSV formula-injection guard | `csvCell` in `packages/company/src/finance.ts`: text starting with `= + - @`, tab or CR gets a leading apostrophe; plain numbers left alone | `finance.test.ts` → "escapes cells and guards against spreadsheet formulas" | Pass (automated) |
| Secrets only in Railway variables | `.env.example` lists names only; repo is public | Review | Done |
| Fake checkout unreachable in Stripe mode | `getFakeCheckout` / `completeFakeCheckout` refuse in Stripe mode → 404 (`apps/company-web/src/app/pay/fake/[sessionId]/page.tsx`) | `memberships.test.ts` → "refuses checkout when the facility can't take payments in Stripe mode" | Pass (automated) |
| Redirects only to safe URLs (Checkout and portal links) | Company web membership helpers | `apps/company-web/src/components/memberships/memberships-ui.test.ts` → "follows http(s) URLs and same-site paths", "refuses script, protocol-relative and credentialed URLs" | Pass (automated) |

### Rate limits

| Scope | Limit | Key | Where |
| --- | --- | --- | --- |
| Start a booking checkout | 20 per 10 min | client IP | `apps/company-web/src/app/_lib/throttle.ts` |
| Send a booking request | 10 per 10 min | client IP | same |
| Start a membership checkout | 5 per 10 min, and 5 per 10 min per email | client IP; email | `packages/company/src/memberships.ts` |
| Open the Billing Portal | 20 per 10 min per IP; 10 per 10 min per membership | client IP; membership | `throttle.ts`; `memberships.ts` |
| Pay the fake checkout | 30 per 10 min per IP; 20 per 10 min per session | client IP; session | `throttle.ts`; `memberships.ts` |
| Owner refund | 10 per minute | staff user | `packages/company/src/finance.ts` |
| Sync with Stripe | 1 per minute | facility | `finance.ts` |
| CSV export | 10 per 10 min | staff user | `apps/company-services/src/app/staff/(app)/payments/export/route.ts` |

### Idempotency keys

| Operation | Key |
| --- | --- |
| Create booking hold | `hold-<booking>` |
| Capture on approval | `capture-<booking>` |
| Release hold | `cancel-<booking>` |
| Facility refund on cancel | `refund-<booking>-facility` |
| Customer self-cancel refund | `refund-<booking>-customer` |
| Refund from the ledger (owner) | `refund-tx-<transaction>-<refundedSoFar>-<amount>` |
| Membership checkout | `membership-checkout-<membership>` |
| Plan product (once per plan) | `plan-product-<plan>` |
| Plan price (per price version) | `plan-price-<plan>-<price>-<currency>-<interval>-<count>-<updatedAt>` |
| Cancel membership now / at period end | `membership-cancel-now-<membership>-v<version>` / `membership-cancel-end-<membership>-v<version>` |
| Resume membership | `membership-resume-<membership>-v<version>` (plus `-clear-cancel-at` when needed) |
| Connected account | `connect-account-<tenant>` |
| Wallet domain | `wallet-domain-<account>-<domain>` |

Stripe keeps idempotency keys for at least 24 hours. A repeat within that
time returns the first result; the same key with different parameters is
rejected by Stripe.

## Cross-tenant endpoint audit

Tenant scope: **slug** = facility looked up from the URL slug; **token** =
unguessable capability token that must belong to that facility;
**session** = staff session's `tenantId`, then `withTenant` (RLS).

### Company web (public)

| Endpoint / action | Who can call | Tenant scope | Role / other checks | Status |
| --- | --- | --- | --- | --- |
| `/book/[slug]` pages, `continueToCheckout` (start hold) | Anyone | slug | Rate limit `checkout-start`; price computed server-side | Done |
| `saveDetails`, payment step (`preparePayment`) | Holder of the checkout token | slug + checkout token (encrypted, httpOnly cookie) | PaymentIntent created on the slug's facility account with server price and fee | Done |
| `sendRequest` (`submitRequest`) | Holder of the checkout token | slug + checkout token | Rate limit `checkout-send`; verifies `requires_capture` with Stripe | Done; `booking-flow.test.ts`, `payments-engine.test.ts` |
| `leaveCheckout` (`abandonCheckout`) | Holder of the checkout token | slug + checkout token | Releases hold | Done |
| `/book/[slug]/b/[publicToken]`, `cancelBooking` (`cancelByToken`) | Holder of the private link | slug + public token (filtered by tenant) | Refund only before the cutoff; full amount | Done; `booking-flow.test.ts` tests 11, 12 |
| `/book/[slug]/memberships` (`listPublicPlans`) | Anyone | slug | Active plans only | Done |
| `/book/[slug]/memberships/join/[planId]`, `startMembership` (`startMembershipCheckout`) | Anyone | slug; plan must belong to that facility | Consent box required; price from plan; refused when the facility can't take payments; rate limits per IP and per email | Done; `memberships.test.ts` checkout tests; consent checked in browser |
| `/book/[slug]/memberships/m/[token]` (`getPublicMembership`) | Holder of the member link | slug + member token | Activation only from verified provider state (server-side Checkout Session read or webhook) | Done; `memberships.test.ts` → "returning with a session that isn't complete stays Confirming payment", "returning from a completed checkout confirms it server-side before any webhook" |
| `openBillingPortal` (`createMembershipPortalUrl`) | Holder of the member link | slug + member token | Rate limits; refused before checkout finishes; portal session for that member's Stripe customer on that facility's account | Done; `memberships.test.ts` portal tests |
| `/pay/fake/[sessionId]`, `payFakeCheckout` | Anyone with the session id | fake session | Fake mode only (404 in Stripe mode); rate limits | Done; `memberships.test.ts` |

### Company services (staff app)

Every money function also checks the role inside the engine, so a
missed check in a page or action still can't leak data.

| Endpoint / action | Who can call | Tenant scope | Role check | Status |
| --- | --- | --- | --- | --- |
| `/api/stripe/connect/start`, `/return` | Owner | session | `requireOwner()` | Done |
| `/staff/payments` (`getFinanceSummary`) | Owner | session + RLS | `finance.view` | Done; `finance.test.ts`; browser: staff see an owner-only notice and no Payments tab |
| `/staff/payments/transactions`, `/[id]` (`listTransactions`, `getTransaction`) | Owner | session + RLS | `finance.view` | Done; `finance.test.ts` → "never shows or refunds another facility's payment" |
| `refundAction` (`refundTransaction`) | Owner | session + RLS | `finance.refund_partial` in the action and engine; amount parsed server-side; 10 per minute | Done; `finance.test.ts` refund tests |
| `syncWithStripeAction` (`syncWithStripe`) | Owner | session; reconciles only the session's facility account | `finance.reconcile`; once a minute | Done; `finance.test.ts` → "is a no-op in demo mode and limited to once a minute in Stripe mode" |
| `/staff/payments/payouts` (`listPayouts`), disputes (`listDisputes`) | Owner | session + RLS | `finance.view` | Done; `finance.test.ts` → "lists only this facility's payouts and disputes" |
| `/staff/payments/export` route (`exportTransactionsCsv`) | Owner | session + RLS | `can(role, "finance.export")` in the route (401 signed out, 403 staff, 429 rate limited) and `requirePermission` in the engine; formula guard; audit logged | Done; `finance.test.ts` CSV tests; browser: staff get 403 "Only the owner can export payments." |
| Settings payouts card (`getConnectStatus`) | Any staff (read) | session | Connect actions owner only | Done; `finance.test.ts` → "describes Connect status in words for any staff member" |
| `/staff/memberships`, `/[id]` (`listMemberships`, `getMembership`) | Owner and staff | session + RLS | `memberships.view` | Done; `memberships.test.ts` → "another facility's staff can't see or change a membership" |
| Cancel / keep membership | Owner | session + RLS | `memberships.manage` | Done; `memberships.test.ts` → "owner cancels at period end and resumes; staff can't" |
| Simulate renewal | Owner | session + RLS | `memberships.manage` and fake mode only | Done; browser-checked |
| Plans (`listPlans`; `createPlan`, `updatePlan`, `archivePlan`) | View: owner and staff; change: owner | session + RLS | `memberships.view` / `plans.manage` | Done; `memberships.test.ts` → "staff can't create, edit or archive plans" |
| Approve, decline (existing) | Owner and staff | session + RLS | Staff session | Done |
| Cancel booking with refund (existing) | Staff: full refund only; owner: full, partial, none | session + RLS | `isOwner` check in `cancelBooking` (same rule as `finance.refund_full` / `finance.refund_partial`, written without `can()`) | Done; `booking-flow.test.ts` → "staff can only refund in full; the owner can refund part" |

### Tymo services

| Endpoint | Who can call | Tenant scope | Check | Status |
| --- | --- | --- | --- | --- |
| `POST /api/stripe/webhook` | Stripe | `event.account` → `tenants.stripe_account_id` | Signature, 1 MB limit, tolerance | Done; `route.test.ts` |
| `/api/cron/tick` | Railway cron or internal scheduler | All tenants (system) | `Authorization: Bearer $CRON_SECRET`; 503 in production without it | Done |
| `/admin` | Tymo operators | All tenants, read-only by design (`withSystem`) | Username, password and `SESSION_SECRET` required in production | Done. Now shows each booking's Tymo fee; the API also computes per-facility fee totals |
| `/api/health` | Anyone | none | Returns only ok/unavailable | Done |
| `/dev/outbox` | Development | n/a | `notFound()` when `NODE_ENV=production` | Done |

## Findings

| # | Severity | Finding | Fix | Status |
| --- | --- | --- | --- | --- |
| F1 | High | Checkout cookies in production could be encrypted with the public fallback `SESSION_SECRET` (`dev-only-session-secret-change-me`) when the variable was unset, so anyone could forge or read them | `requireSessionSecret()` fails closed in production (`checkout-store.ts`) | Fixed in this work (code read; no automated test) |
| F2 | High | The webhook handled only `account.updated`. Refunds and disputes made in Stripe's Dashboard, payouts and fees never reached Tymo | Full event list, re-fetch, ledger appliers, hourly reconciliation | Fixed in this work (automated tests pass; real deliveries need Stripe test mode) |
| F3 | Medium | Raw provider error text was shown to customers (`ensurePaymentHold` returned `err.message`; staff refund and release errors included Stripe's reason) | Friendly messages; raw errors only in server logs via `logPaymentError` (`public.ts`, `staff.ts`); same for memberships and Stripe.js errors | Fixed in this work (tested) |
| F4 | Medium | No rate limiting on public checkout and other money endpoints | DB-backed rate limits (`rate_limit_buckets`), see the table above | Fixed in this work (tested) |
| F5 | Medium | Booking fee came from `TYMO_FEE_BPS` only, defaulting to 2% everywhere, so a production deploy would charge a fee nobody had decided | Per-facility override and fixed part (`resolveFeeBps`, `platformFeeCents`); production default 0 until set | Fixed in this work (tested) |
| F6 | Medium | Connected accounts were created with country `us` and currency `usd` hard-coded | Read from `tenants.country` / `tenants.currency` (`connect.ts`, `stripe.ts`) | Fixed in this work (tested) |
| F7 | Low | Connect status refresh only stored `charges_enabled` and `details_submitted` (payouts and requirements were invisible to owners) | Stores payouts, requirements due, disabled reason and sync time (`refreshConnectStatus`) | Fixed in this work (tested) |
| F8 | Low | Webhook log lines included full error text that could contain request details | One-line logs with type, id and account; secrets redacted | Fixed in this work (tested) |
| F9 | High | **Fake payments in production.** Without `STRIPE_SECRET_KEY`, payments silently fell back to the fake provider, which treats unknown payment ids as authorized holds. A misconfigured real-facility deployment would have confirmed bookings without charging anyone | Production refuses fake payments unless `PAYMENTS_MODE=fake` or a demo flag (`TYMO_DEMO`, `TYMO_SEED_DEMO`, `TYMO_PUBLIC_PREVIEW`) is set; `getPaymentProvider` throws `PaymentsNotConfiguredError` and logs why | Fixed in this work (tested in `env.test.ts`) |
| F10 | Low | CSV exports weren't in the financial audit log | Each export writes `payment.export` with who, row count, whether the 10,000-row cap was hit, and filters | Fixed in this work (tested) |

## Open risks

| # | Risk | Severity | Suggested action |
| --- | --- | --- | --- |
| R1 | Closed: see finding F9 | — | Still set `PAYMENTS_MODE` explicitly on every Railway service |
| R2 | **Client IP for rate limits** is the first `X-Forwarded-For` value. If Railway's proxy appends rather than replaces that header, a caller can forge it and dodge per-IP limits | Medium | Confirm Railway's header behavior on staging; otherwise use the last hop or Railway's own client-IP header |
| R3 | Rate limiting fails open when the database errors (deliberate, so checkout never breaks) | Low | Alert on `[rate-limit] … allowing` log lines |
| R4 | Staff sign-in is email magic link only; sessions last 30 days; no step-up for refunds or exports | Medium | Consider shorter owner sessions or re-confirmation for refunds over a threshold and exports |
| R5 | One `STRIPE_SECRET_KEY` can act on every connected facility | High impact, low likelihood | Keep it only in Railway; restrict Railway access; consider restricted keys once tested; rotate on staff changes |
| R6 | Reconciliation reads at most 100 payments from the last 30 days and 50 payouts per facility per run | Low | Add pagination before a facility exceeds ~100 Tymo payments in 30 days |
| R7 | Tymo cannot pause payouts or debit a facility (`losses_collector: stripe`) | Accepted | Business decision; see [BUSINESS_DECISIONS.md](BUSINESS_DECISIONS.md) |
| R8 | The Tymo admin console reads all facilities (by design) behind one shared username and password | Medium | Per-operator accounts and MFA before more operators join |
| R9 | Facilities can change Billing settings (retries, final action) that Tymo's member statuses depend on | Low | Document recommended settings at onboarding ([STRIPE_SETUP.md](STRIPE_SETUP.md#7-billing-settings-each-facility-controls)) |
| R10 | Webhook endpoint is public; signature checks run per request | Low | Railway/edge rate limiting if abuse appears |
| R11 | Nothing has run against real Stripe yet: signatures from real deliveries, Accounts v2 onboarding, Billing Portal, test clocks, wallets | Medium | Run `npm run stripe:smoke` and part B of [PAYMENT_TESTING.md](PAYMENT_TESTING.md) on staging before any facility uses Stripe mode |
| R12 | ~~No raw-SQL RLS test for the new payment tables, and no test for the production `SESSION_SECRET` check~~ Closed: `payments-rls.test.ts` and `env.test.ts` | — | Done |

## Remaining checks

- [ ] Run the smoke script and the Stripe test-mode session (R11).
- [ ] Confirm Railway's `X-Forwarded-For` behavior (R2).
- [x] Add the two missing tests (R12).
- [ ] No secrets, real names or real facility data in the diff.
