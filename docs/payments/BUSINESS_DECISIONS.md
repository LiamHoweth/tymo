# Payment business decisions

Decisions the founders own. Each one says what it is, the options, a
recommendation, what is built today, and which setting or code it maps
to, so a decision can be carried out without guessing.

> **Status (2026-11-28).** "Current" describes the integrated code on
> `payments-stripe-connect`, which passes its automated tests. Items marked
> **(check with Stripe)** are Stripe facts that haven't been confirmed in a
> sandbox yet. None of this is legal or tax advice; check the items that
> mention an accountant or lawyer with one.

## Summary

| # | Decision | Current | Recommendation | Needs |
| --- | --- | --- | --- | --- |
| 1 | Platform fee rate and fixed part | 2% in development; **0% in production until set** | Set a pilot rate deliberately per environment | Founders |
| 2 | Fee on memberships | Same percent as bookings; fixed part not applied | Keep | Founders |
| 3 | Who pays Stripe processing fees | Facility | Keep | Founders |
| 4 | Who carries losses (negative balances) | Stripe | Keep | Founders |
| 5 | Tymo's fee when a payment is disputed | Kept (not returned automatically) | Keep for pilot; revisit if a facility objects | Founders |
| 6 | Tymo's fee on refunds | Returned in proportion | Keep | Founders |
| 7 | Refund authority | Staff: full refund on cancel. Owner: full, partial or none | Keep | Founders |
| 8 | Membership cancellation and proration | Cancel at period end (default), cancel now with no automatic refund, resume; no plan switching | Keep | Founders |
| 9 | Failed-payment recovery | Facility's Stripe Smart Retries settings | Recommend settings at onboarding | Founders + facility |
| 10 | Sales tax | Stripe Tax off; facility responsible | Keep for pilot, confirm with an accountant | Founders + accountant |
| 11 | Payout schedule | Facility controls in its Dashboard | Keep | Facility |
| 12 | Statement descriptors | Facility's name | Keep | Founders |
| 13 | Launch countries and currencies | US / USD | US / USD only for the pilot | Founders |
| 14 | Card holds vs approval window | 48 h window, 96 h cap, never past Stripe's `capture_before` − 1 h | Keep | Founders |
| 15 | Receipts | Stripe receipts from the facility plus Tymo booking emails | Keep both; review wording | Founders |
| 16 | How Tymo bills its own subscription | Out of scope | Separate decision | Founders |

## 1. Platform fee rate and fixed part

**Context.** Tymo's revenue from payments is the application fee taken
from each payment on the facility's account. The rate is configuration,
not code.

**Options.** (a) Percent only (for example 2%). (b) Percent plus a fixed
amount per booking (for example 1% + $0.50). (c) No per-payment fee;
charge a monthly SaaS price instead (see 16). (d) Different rates per
facility (pilot discounts).

**Recommendation.** Pick one pilot rate and set it on purpose in each
environment. Use per-facility overrides for pilot deals.

**Current and mapping.**

| Setting | Effect |
| --- | --- |
| `TYMO_FEE_BPS` (Railway, all three booking services) | Default percent in basis points (200 = 2%). Unset: 200 in development, **0 in production** |
| `tenants.platform_fee_bps` | Per-facility percent; overrides `TYMO_FEE_BPS` when set |
| `tenants.platform_fee_fixed_cents` | Fixed part per booking, in minor units (default 0) |
| `packages/platform/src/payments/fees.ts` | Math: rounded half up; fee never exceeds the payment; rates over 2,000 bps (20%) or invalid treated as 0 |

The staff Settings payouts card shows the fee in words ("2% per payment",
"2% + $0.30 per payment", "No Tymo fee"). Changing the rate affects new
bookings and new memberships only: a member keeps the percent that was
set on their subscription when they joined.

## 2. Fee on memberships

**Context.** Subscriptions take Tymo's cut as `application_fee_percent`,
a percent of each invoice. Stripe has no fixed-amount equivalent on
subscriptions here, so the fixed part is not applied to memberships.

**Options.** (a) Same percent as bookings (current). (b) A lower or zero
percent on memberships to encourage facilities to sell them. (c) A
separate membership rate (needs a new setting).

**Recommendation.** (a) for the pilot.

**Mapping.** `applicationFeePercent(feeBps)` in `fees.ts` (200 bps → 2);
set on the Checkout Session's subscription. A separate membership rate
would need a new additive tenant column.

## 3. Who pays Stripe processing fees

**Context.** With direct charges and `fees_collector: stripe`, Stripe
bills its card and Billing fees to the facility's account. Tymo's fee is
on top.

**Options.** (a) Facility pays (current). (b) Tymo pays, which requires
`fees_collector: application` and Tymo absorbing or repricing fees.
(c) Pass fees to customers as a surcharge (card surcharging rules vary by
state and network; legal review needed).

**Recommendation.** (a).

**Mapping.** `defaults.responsibilities.fees_collector` in
`createConnectedAccount` (`packages/platform/src/payments/stripe.ts`).
Changing it applies only to newly created accounts.

## 4. Who carries losses

**Context.** If a facility's Stripe balance goes negative (refunds or
disputes larger than its balance) and can't be recovered, someone eats
the loss.

**Options.** (a) Stripe (`losses_collector: stripe`, current). (b) Tymo
(`losses_collector: application`): Tymo could then pause payouts and debit
accounts, but carries the risk.

**Recommendation.** (a). The trade-off: Tymo can't pause a facility's
payouts or pull money back. Stripe does risk management with the
facility directly.

**Mapping.** `defaults.responsibilities.losses_collector` in
`createConnectedAccount`. New accounts only.

## Disputes and Tymo's fee

*(Decision 5.)*

**Context.** When a customer disputes a charge, Stripe takes the amount
and its dispute fee from the facility. Stripe does **not** return Tymo's
application fee automatically (verified in Stripe's docs).

**Options.** (a) Keep the fee (current). (b) Return it when the facility
loses the dispute (Tymo refunds the application fee through Stripe's
application fee refund API; needs code). (c) Return it on every dispute.

**Recommendation.** (a) for the pilot; offer (b) if facilities push back.
Disputes on facility rentals should be rare.

**Mapping.** Nothing in code returns it today. (b) would be a new step in
the dispute applier (`sync-ledger.ts`) triggered by `charge.dispute.closed`
with status `lost`.

## 6. Tymo's fee on refunds

**Context.** On a refund, Tymo can keep or return its fee.

**Options.** (a) Return in proportion (current): a 1/3 refund returns 1/3
of the fee. (b) Keep the fee on refunds. (c) Return only on full refunds.

**Recommendation.** (a). It's fair and easy to explain to facilities.

**Mapping.** `refund_application_fee: true` on every refund
(`provider.refund(... refundApplicationFee: true)` in
`packages/company/src/staff.ts` and `public.ts`, and owner refunds of
membership payments in `finance.ts`). Tested: a $10 refund of a $45
payment returned $0.20 of Tymo's $0.90 fee.
Display math: `applicationFeeRefundCents` in `fees.ts`.

## 7. Refund authority

**Context.** Who in a facility can give money back.

**Options.** (a) Current: staff can cancel a booking with a **full**
refund only; owner can give full, partial or no refund, and refund
membership payments. (b) Let staff give partial refunds. (c) Require the
owner for every refund.

**Recommendation.** (a), as in the v1 spec.

**Mapping.** `packages/platform/src/auth/permissions.ts`:
`finance.refund_full` (owner, staff), `finance.refund_partial` (owner).
Booking refunds: `cancelBooking` in `packages/company/src/staff.ts`.
Membership payment refunds: `refundTransaction` in
`packages/company/src/finance.ts`.

## 8. Membership cancellation and proration

**Context.** Members and owners need to stop memberships; plan prices
can change.

**Current.**

| Action | Who | Effect |
| --- | --- | --- |
| Cancel at period end | Member (Billing Portal) or owner | Access until the paid period ends; no refund needed |
| Cancel now | Owner | Ends immediately; **no automatic refund**; owner can refund the last payment from the transaction page |
| Keep membership (resume) | Owner | Undoes a pending cancel at period end |
| Price change on a plan | Owner | New Stripe Price for new members; existing members keep their price |
| Plan switching | Nobody | Not offered (no proration) |

**Options.** Prorated refunds on cancel-now; allowing plan switches with
Stripe proration; a minimum term.

**Recommendation.** Keep the current policy for the pilot. Write it in
the facility's membership terms shown at join.

**Mapping.** `cancelMembership`, `resumeMembership`, `updatePlan` in
`packages/company/src/memberships.ts`; Billing Portal configuration from
`ensurePortalConfiguration` in `stripe.ts` (card update, invoice history,
cancel at period end; plan switching and customer edits off);
subscriptions use flexible billing mode; cancel now uses `prorate: false`.

## Failed-payment recovery

*(Decision 9.)*

**Context.** When a renewal fails, Stripe retries. The schedule and what
happens after the last retry are set by each facility in its own Stripe
Dashboard (Tymo can't change them on full-Dashboard accounts without
asking).

**Options for the final action.** (a) Cancel the subscription (Tymo shows
"Cancelled"). (b) Mark it unpaid (Tymo shows unpaid; the member keeps the
membership record but owes money). (c) Leave it past due.

**Recommendation.** Smart Retries on with Stripe's recommended schedule,
failed-payment emails on, final action **cancel the subscription**.
Walk each facility through this at onboarding
([STRIPE_SETUP.md](STRIPE_SETUP.md#7-billing-settings-each-facility-controls)).

**Mapping.** Tymo reflects whatever Stripe reports: `past_due`, `unpaid`,
`canceled` from `customer.subscription.*` and `invoice.payment_failed`
webhooks. Staff see "Payment failed"; the member page asks for a new
card through the Billing Portal.

## 10. Sales tax

**Context.** The facility is the merchant of record, so collecting and
remitting sales tax on rentals and memberships is the facility's
responsibility. Whether field rentals and memberships are taxable varies
by state and city. Stripe Tax is **not** enabled.

**Options.** (a) Facility handles tax outside Tymo; prices shown are the
total charged (current). (b) Enable Stripe Tax on each connected account
(facility registers with its tax authorities; Stripe Tax has its own
fees; needs code to send tax behavior and addresses). (c) A fixed tax rate
per facility added to prices (needs code).

**Recommendation.** (a) for the pilot, confirmed with an accountant and
stated in the facility agreement. Revisit before scaling.

**Mapping.** None today. (b) or (c) would need additive tenant settings
and changes to holds and Checkout.

## 11. Payout schedule

**Context.** Payouts go from the facility's Stripe balance to its bank.

**Current.** The facility controls the schedule in its own Dashboard
(Stripe's default in the US is daily automatic payouts). Tymo shows
payouts read-only. Tymo can't pause them (decision 4).

**Recommendation.** Keep.

**Mapping.** `payouts` table; `payout.*` webhooks; `listPayouts`.

## 12. Statement descriptors

**Context.** What appears on the renter's card statement.

**Current.** Set at account creation from `tenants.statement_descriptor`,
else the facility's legal name, cleaned to Stripe's rules (max 22
characters, at least one letter, no `< > \ ' " *`). The facility can
change it in its Dashboard. The provider can send a per-payment suffix
(`statementDescriptorSuffix`), but bookings don't set one today.

**Options.** Facility name only (current); facility name plus a booking
suffix such as the field code; a Tymo prefix (not appropriate: the charge
is the facility's).

**Recommendation.** Facility name only. Confirm each facility's
descriptor is recognizable to reduce "I don't recognize this" disputes.

**Mapping.** `cleanDescriptor` and `createConnectedAccount` in
`stripe.ts` / `stripe-map.ts`; `tenants.statement_descriptor`.

## 13. Launch countries and currencies

**Recommendation.** US / USD only for the pilot. Other countries need
Stripe availability, enabling the country in Connect onboarding, local
payment method choices, tax, and legal review of terms and consumer
rules. See the matrix below.

**Mapping.** `tenants.country`, `tenants.currency`; Connect onboarding
countries in the Stripe Dashboard.

## 14. Card holds vs the approval window

**Context.** Bookings hold the card at request and charge it when staff
approve. Card networks limit how long a hold stays valid. For online card
payments that is typically up to about 7 days and can be shorter for some
networks and cards; Stripe reports the exact deadline per payment as
`capture_before` (check Stripe's "place a hold" docs for the current
per-network table).

**Current.** Approval deadline = earliest of request + 48 h, start − 2 h,
`capture_before` − 1 h, request + 96 h (per-facility settings). If staff
miss it, the request expires and the hold is released. The card is
charged at approval, not at the event, so bookings far in the future are
fine.

**Options.** Shorter windows (faster answers for renters); extended
authorization (longer holds, only for some business types and at extra
cost).

**Recommendation.** Keep. Staff reminders go out at 24 h and 2 h left.

**Mapping.** `approval_window_minutes`, `approval_cutoff_before_start_minutes`,
`approval_window_cap_minutes` on `tenants`; `approvalDeadline` in
`packages/company/src/core/rules.ts`.

## 15. Receipts

**Context.** Two kinds of messages reach customers.

**Current.**

| Message | Sent by | When |
| --- | --- | --- |
| Booking emails (requested, approved, declined, cancelled, with the private link) | Tymo, from the facility's name | Every booking state change |
| Stripe receipt for a booking | Stripe, as the facility | Live mode, on capture, because holds set `receipt_email` (sent regardless of the facility's email setting) |
| Membership receipts and invoices | Stripe, as the facility | Per the facility's Stripe email settings |
| Failed renewal emails | Stripe, as the facility | Per the facility's Smart Retries email settings |

**Options.** Keep both for bookings (current); drop `receipt_email` so
only Tymo emails; add receipt details to Tymo's emails.

**Recommendation.** Keep both: the Stripe receipt is the official payment
record from the facility; Tymo's email carries the booking details.
Review wording so they don't contradict.

**Mapping.** `receiptEmail` in `createHold` (`packages/company/src/public.ts`);
email templates in `packages/platform/src/email/`.

## 16. How Tymo bills its own subscription

Out of scope for this work. If Tymo charges facilities a monthly price,
that is Tymo selling to the facility on Tymo's own Stripe account (not
Connect), and is separate from application fees. Decide alongside
decision 1.

## International capability matrix

Labels: **Available now** (built and usable), **Needs configuration**
(no code, settings only), **Needs legal or business registration**,
**Needs code**.

| Capability | Label | Notes |
| --- | --- | --- |
| Currencies and minor units | Available now | `packages/shared/src/money.ts`: zero-decimal (JPY…) and three-decimal (KWD…) currencies, Stripe minimum charges, formatting; `tenants.currency`. Minimums and zero-decimal list per docs.stripe.com/currencies; the three-decimal list wasn't on the current Stripe page **(check with Stripe)** |
| Country-specific onboarding | Available now (code) + Needs configuration | `tenants.country` and `tenants.currency` are passed to account creation; enable the country in Connect onboarding options |
| Connect availability per country | Needs legal or business registration | Stripe must support the facility's country for full-Dashboard direct-charge accounts with a US platform **(check with Stripe per country)** |
| Local payment methods (memberships) | Needs configuration | `createSubscriptionCheckout` doesn't restrict payment method types, so hosted Checkout offers the recurring-capable methods the facility enables in its Dashboard. Tymo's sync assumes card-like timing; delayed methods (bank debits) need a test before enabling |
| Local payment methods (bookings) | Needs code | Holds are card-only (manual capture); most local methods can't be held and captured later |
| SCA / 3-D Secure | Available now | Payment Element and Checkout handle authentication |
| Tax / VAT | Needs decision + legal or business registration | See decision 10 |
| Cross-border cards and currency conversion | Needs configuration | Facility settles in its default currency; charging in another currency converts at Stripe's rate with a conversion fee (paid by the facility). How Tymo's fee is converted into Tymo's balance currency **(check with Stripe)** |
| Time zones | Available now | Luxon with `tenants.time_zone`; DST handled |
| Regional formatting (money, dates) | Available now | `Intl` with a locale parameter; UI copy is English only (translation needs code) |
| Consumer and recurring-billing rules (auto-renewal notices, cancellation rights) | Needs legal or business registration | Varies by US state and by country; consent checkbox exists at join |
