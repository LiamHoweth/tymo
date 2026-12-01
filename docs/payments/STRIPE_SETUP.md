# Stripe setup

Step-by-step for the founding team. No code needed. Do every step in
**test mode or a sandbox** first; nothing here moves real money until
Tymo's Stripe account is activated with TYMO LLC's business details and
someone deliberately switches on live keys.

> **Status (2026-11-30).** Stripe test mode is enabled on the Tymo
> project's staging `tymo-services`, and the Connect webhook received
> sandbox events. Redbud's connected account still needs hosted
> onboarding. See [PAYMENT_TESTING.md](PAYMENT_TESTING.md) for the smoke
> and walkthrough results. Store Stripe variables on `tymo-services`
> in the **Tymo** Railway project. The Dashboard
> steps come from Stripe's docs, and Stripe renames menus from time to
> time; if a label below doesn't match, search the Dashboard for the
> setting's name.

**Rules for everyone:**

- Keys and signing secrets go **only** into Railway variables (or your own
  `.env.local` on your laptop). Never paste them into chat, email, issues,
  docs or this repository. The repo is public. Set them with
  `railway variable set <NAME> --stdin` and paste the value, or in the
  Railway dashboard; never as a command-line argument.
- Use test keys (`sk_test_`, `pk_test_`) everywhere except the production
  deployment. The app refuses live keys unless `TYMO_ALLOW_LIVE_PAYMENTS=1`
  is also set.
- Use the fictional "Redbud Soccer Complex" for test facilities. Don't type
  real facility or customer names into test data.

## What works now and what needs the EIN

| Works today in sandbox / test mode (no EIN) | Needs TYMO LLC business verification / EIN (live mode) |
| --- | --- |
| Creating Tymo's Stripe account and a sandbox | Activating Tymo's platform account: legal name TYMO LLC, EIN, business address, representative (name, date of birth, SSN last 4), website, support phone and email |
| Test API keys, test webhook endpoint, Stripe CLI | Live API keys and a live webhook endpoint (separate signing secret) |
| Connect platform setup and branding in test mode | Live Connect: creating real connected accounts for real facilities |
| Creating test facilities and finishing test onboarding with Stripe's test data | Each real facility's own onboarding (the facility's EIN, representative, bank) |
| Booking holds, approval capture, decline, refunds with test cards | Charging real cards |
| Memberships: Checkout, renewals, failed renewals, Billing Portal | Real recurring billing |
| Webhook delivery, retries, duplicate and out-of-order tests | Tymo receiving application fees as payouts (needs Tymo's bank account) |
| Disputes with Stripe's dispute test card | Responding to real disputes (the facility does this) |
| Apple Pay and Google Pay in test mode on a real device | Apple Pay / Google Pay with real cards on the production domain |
| Test clocks on the platform account and sandbox connected accounts | Stripe Tax registration (only if the team decides to use it) |

"Works today" means Stripe allows it without the EIN. See
[PAYMENT_TESTING.md](PAYMENT_TESTING.md) for Tymo's sandbox checks.

## 1. Create Tymo's Stripe account

1. Go to dashboard.stripe.com/register. Use a Tymo business email that
   more than one founder can reach.
2. Turn on two-step authentication for every person who signs in
   (profile → **Security**). Each founder gets their own Stripe login.
   Don't share one.
3. Skip "Activate payments" for now. Live activation needs TYMO LLC's
   EIN; everything else works without it.

## 2. Sandbox or test mode

Stripe offers **sandboxes** (separate test environments with their own
keys and settings) and the older **test mode** toggle. Either works.

1. Recommended: open the account menu (top left) → **Sandboxes** →
   **Create sandbox**, name it `Tymo staging`.
2. Everything below (Connect settings, keys, webhook) is set **inside that
   sandbox**. Settings do not copy between a sandbox, test mode and live
   mode. You will repeat steps 3 to 5 in live mode later.

## 3. Connect platform setup

1. In the sandbox, open **Connect** (or search "Connect") → **Get started**.
2. When asked what you're building, choose a **platform** where businesses
   (facilities) sell to their own customers.
3. If Stripe asks about responsibilities or a platform profile, answer:

   | Question | Answer |
   | --- | --- |
   | Who pays Stripe fees? | The connected account (the facility) |
   | Who is responsible for negative balances / losses? | Stripe |
   | Dashboard access for connected accounts | Full Stripe Dashboard |
   | Charge type | Direct charges |
   | Industry | Sports facility / field rentals |

   The code sets these on each account it creates (Accounts v2:
   `dashboard: full`, `fees_collector: stripe`, `losses_collector: stripe`).
   The Dashboard answers should match.
4. **Settings → Connect → Onboarding options** (wording may vary):
   - Countries: start with **United States** only.
   - Let Stripe collect requirements ("eventually due") with Stripe-hosted
     onboarding. Tymo sends owners to Stripe's hosted page; it never
     collects their tax ID or bank details itself.
5. **Settings → Connect → Branding**: Tymo's name, icon, brand color and
   support email. Owners see these on Stripe's onboarding page.
6. **Settings → Business → Public details**: support email and website.
   (In live mode these become required.)

## 4. API keys: where each one goes

Open **Developers → API keys** inside the sandbox.

| Key | Looks like | Where it goes | Who reads it |
| --- | --- | --- | --- |
| Publishable key | `pk_test_...` | `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` on staging **tymo-services** | Safe to be public. tymo-services sends it to the booking page with the facility's connected account id (`FacilityPublic.payments`). It is inlined at build time, so changing it needs a rebuild/redeploy of tymo-services |
| Secret key | `sk_test_...` | `STRIPE_SECRET_KEY` on staging **tymo-services** only | Server only. Never in the browser, never on a company app |
| (later) Live secret key | `sk_live_...` | Production tymo-services only, together with `TYMO_ALLOW_LIVE_PAYMENTS=1` | Only after [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) is complete |

Also set `PAYMENTS_MODE=stripe` and `TYMO_FEE_BPS` on the same
tymo-services. Only tymo-services reads them; company website and staff
app need no payment variables at all. On a laptop, no secret key means
simulated (fake) payments. On Railway, a tymo-services with no key that
isn't marked as a demo refuses to take payments at all, so a forgotten
key shows up as an error, never as unpaid bookings. Full
variable table:
[RAILWAY_DEPLOYMENT.md](RAILWAY_DEPLOYMENT.md).

Restricted keys (`rk_test_`) are accepted by the code. Whether a
restricted key covers every API Tymo calls (Accounts v2, Billing, payment
method domains) has not been tested, so start with the standard secret
key.

## 5. Webhook endpoint

Tymo needs one endpoint that receives **events on connected accounts**.

1. **Developers → Webhooks** (sometimes **Workbench → Event destinations**)
   → **Add endpoint** / **Add destination**.
2. **Events from:** **Connected accounts** ("events on connected
   accounts"). Not "Your account".
3. **API version:** `2026-11-18.endive` (the version the code is pinned
   to). Tymo re-reads each object from Stripe, so a mismatch isn't fatal,
   but keep them equal.
4. **URL:** `https://tymo-services-staging-da23e342.up.railway.app/api/stripe/webhook`,
   the public domain of `tymo-services` in the Tymo project's staging
   environment; see [RAILWAY_DEPLOYMENT.md](RAILWAY_DEPLOYMENT.md).
5. **Events:** select the list below.
6. Save, then reveal the **Signing secret** (`whsec_...`) and put it in
   `STRIPE_WEBHOOK_SECRET` on staging **tymo-services** only. Redeploy.

**Or create it with the script.** Once `STRIPE_SECRET_KEY` is on staging
tymo-services, `npm run stripe:webhook` creates (or recreates) the endpoint
with the pinned API version and exactly the events below, and prints only
the signing secret, straight into Railway. It refuses live keys.

```bash
railway ssh -p Tymo -s tymo-services -e staging -- \
  "cd /app && npm run -s stripe:webhook -- https://tymo-services-staging-da23e342.up.railway.app/api/stripe/webhook" \
  | railway variable set STRIPE_WEBHOOK_SECRET --stdin -p Tymo -s tymo-services -e staging
```

Recreating deletes the old endpoint with the same URL, so it also rotates
the secret.

The event list is `STRIPE_WEBHOOK_EVENTS` in
`packages/platform/src/payments/stripe-events.ts` (47 events). Select
exactly these; if the code list changes, update this table and the
Dashboard together.

| Area | Events |
| --- | --- |
| Facility account | `account.updated` |
| Booking payments | `payment_intent.created`, `payment_intent.amount_capturable_updated`, `payment_intent.processing`, `payment_intent.requires_action`, `payment_intent.payment_failed`, `payment_intent.succeeded`, `payment_intent.canceled` |
| Charges and fees | `charge.succeeded`, `charge.captured`, `charge.updated`, `charge.failed`, `charge.expired`, `charge.refunded` |
| Refunds | `charge.refund.updated`, `refund.created`, `refund.updated`, `refund.failed` |
| Disputes | `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`, `charge.dispute.funds_withdrawn`, `charge.dispute.funds_reinstated` |
| Payouts | `payout.created`, `payout.updated`, `payout.paid`, `payout.failed`, `payout.canceled`, `payout.reconciliation_completed` |
| Membership checkout | `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` |
| Subscriptions | `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `customer.subscription.pending_update_applied`, `customer.subscription.pending_update_expired` |
| Invoices | `invoice.paid`, `invoice.payment_failed`, `invoice.payment_action_required`, `invoice.finalized`, `invoice.updated`, `invoice.voided`, `invoice.marked_uncollectible` |

Notes:

- `account.updated` (a v1 event) still fires for the Accounts v2 accounts
  Tymo creates. Stripe's v2 "thin" events go to a platform-scope
  destination, which Tymo does not use yet.
- **Rotating the secret:** Stripe lets you roll a signing secret with an
  overlap period. Set `STRIPE_WEBHOOK_SECRET` to `new,old`
  (comma-separated), redeploy, then remove the old one when Stripe stops
  using it.
- A second endpoint (for example a platform-scope one later) gets its own
  secret; add it to the same comma-separated variable.

## 6. Connect a test facility

1. Sign in to the staff app (staging `redbud-staff`) as the owner of the
   test facility. Stripe sends the owner back to the URL in that app's
   `TYMO_API_CLIENTS` entry, so it must be the app's public address.
2. **Settings → Connect payouts**. Stripe's hosted onboarding opens.
3. In test mode, use Stripe's test data (values from Stripe's Connect
   testing docs; not yet tried by the team):

   | Field | Test value |
   | --- | --- |
   | Phone verification code | `000000` |
   | Date of birth | `01/01/1901` (passes verification) |
   | SSN | `000-00-0000` |
   | Address line 1 | `address_full_match` |
   | Bank routing number | `110000000` |
   | Bank account number | `000123456789` |
   | Business name | `Redbud Soccer Complex` (fictional) |

4. You land back on Settings. The payouts card should say **Connected**
   (it may say "Under review" or "Needs details" for a few seconds until
   `account.updated` arrives). If Stripe still needs something, the card
   lists it in words and the button reads **Finish payout setup**.

## 7. Billing settings each facility controls

With a full Dashboard, each facility owns these settings in **its own**
Stripe Dashboard. Tymo should walk new facilities through them at
onboarding. Recommended starting values (a business decision; see
[BUSINESS_DECISIONS.md](BUSINESS_DECISIONS.md#failed-payment-recovery)):

| Setting (facility's Dashboard) | Recommendation |
| --- | --- |
| **Billing → Revenue recovery → Retries**: Smart Retries | On, Stripe's recommended schedule |
| After all retries fail | Cancel the subscription (Tymo shows "Cancelled") |
| **Billing → Revenue recovery → Emails**: failed payment emails | On, with a link to update the card |
| Expiring card reminders | On |
| **Settings → Business → Customer emails**: successful payments | On (receipts come from the facility) |
| **Settings → Business → Customer emails**: refunds | On |
| Payout schedule (**Settings → Payouts**) | Facility's choice (daily automatic is Stripe's default in the US) |
| Statement descriptor (**Settings → Business → Public details**) | The facility's recognizable name, max 22 characters |

Notes:

- When `fees_collector` is `stripe`, Stripe Billing fees for
  subscriptions are paid by the facility, like its card fees.
- Booking holds set `receipt_email`, so Stripe emails a receipt in live
  mode when the hold is captured, regardless of the facility's email
  settings. Stripe does not send receipts automatically in test mode.

## 8. Apple Pay and Google Pay

1. Both appear in the booking Payment Element only when the company
   website's domain is registered **on that facility's connected
   account**. Tymo does this automatically through the API once the
   facility's charges are enabled (when the owner returns from
   onboarding), and retries on the next status refresh if Stripe reports
   a wallet as not active yet. Each facility gets its own registration.
2. The page must be served over HTTPS on that exact domain (not a Railway
   internal URL).
3. The customer's device needs a wallet with a card (Safari with Apple
   Pay, Chrome with Google Pay).
4. In test mode a real wallet card is used but not charged.
5. Check the facility's **Settings → Payment methods** if a wallet still
   doesn't show.

## 9. Test cards

Any future expiry date, any 3-digit CVC, any ZIP.

| Card number | Result | Use for |
| --- | --- | --- |
| `4242 4242 4242 4242` | Succeeds | Happy path |
| `4000 0000 0000 0002` | Declined (generic) | Decline message |
| `4000 0000 0000 9995` | Declined, insufficient funds | Decline message |
| `4000 0027 6000 3184` | Asks for 3-D Secure every time | Authentication; complete or fail it in Stripe's test dialog |
| `4000 0000 0000 0341` | Saves fine, then fails when charged | Failed membership renewal |
| `4000 0000 0000 0259` | Payment succeeds, then is disputed (fraudulent) | Disputes |

Fake mode (no Stripe keys) mimics these: `4242…` succeeds,
`4000 0000 0000 0002` declines, `4000 0027 6000 3184` asks for
authentication on the fake membership checkout, and `4000 0000 0000 0341`
pays at join but fails on renewals.

## 10. Stripe CLI (engineers)

Install from docs.stripe.com/stripe-cli, then `stripe login` and pick the
sandbox.

```bash
# Forward connected-account events to local tymo-services.
# --all-snapshot is needed for snapshot events at the Connect scope.
stripe listen --all-snapshot --forward-connect-to localhost:3002/api/stripe/webhook
# It prints a whsec_ secret: put it in apps/tymo-services/.env.local as
# STRIPE_WEBHOOK_SECRET and restart tymo-services.

# Fire a test event on a test connected account.
stripe trigger payment_intent.succeeded --stripe-account acct_...
```

More recipes: [PAYMENT_TESTING.md](PAYMENT_TESTING.md#stripe-cli-recipes).

### Smoke test on staging

`npm run stripe:smoke` checks Tymo's Stripe calls against one onboarded
test connected account. Run it **inside** the staging tymo-services
container with `railway ssh`, which already has the test key, so the key
never reaches a laptop. Don't use `railway run`: it copies the variables
to your machine.

```bash
railway ssh -p Tymo -s tymo-services -e staging
# inside the container:
cd /app        # check with `ls package.json`
STRIPE_SMOKE_ACCOUNT=acct_... npm run stripe:smoke
```

`STRIPE_SMOKE_ACCOUNT` (not a secret) can be given inline like this or
set on staging tymo-services. Use the Redbud test account from step 6
(Stripe → Connect → Accounts). Optional
`STRIPE_SMOKE_WALLET_DOMAIN=<staging company web host>` runs the wallet
step. The script refuses live keys and prints PASS / FAIL / SKIP per
step.

## 11. Going live later (not now)

Only after [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md) and with
explicit sign-off from the founders:

1. Activate the platform account with TYMO LLC's details and bank account.
2. Repeat steps 3 to 5 in **live mode** (Connect settings, branding, live
   webhook endpoint with its own signing secret).
3. Put live keys only on **production tymo-services** in the Tymo
   project, with `TYMO_ALLOW_LIVE_PAYMENTS=1` and a deliberate
   `TYMO_FEE_BPS`.
4. Each real facility onboards itself with its own business details.
