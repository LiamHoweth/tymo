import type Stripe from "stripe";
import type {
  CheckoutSessionInfo,
  ConnectedAccountStatus,
  DisputeInfo,
  HoldInfo,
  HoldStatus,
  InvoiceInfo,
  LedgerStatus,
  PaymentDetails,
  PayoutInfo,
  PayoutStatus,
  RefundInfo,
  RefundStatus,
  SubscriptionInfo,
  SubscriptionStatus,
} from "./types";

/**
 * Pure mappers from Stripe API objects to Tymo's normalized payment shapes.
 *
 * No I/O, no secrets and deliberately no "server-only" import: the Stripe
 * test-mode smoke script (packages/platform/scripts/stripe-smoke.ts) runs
 * these against real API responses outside Next.js. Every amount stays in
 * integer minor units exactly as Stripe sent it; instants become UTC Dates.
 */

type Expandable<T extends { id: string }> = string | T | null | undefined;

/** Id of an expandable field, whether Stripe sent the id or the expanded object. */
export function idOf(value: Expandable<{ id: string }>): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

/** The expanded object of an expandable field, or null when Stripe sent only the id. */
function expanded<T extends { id: string }>(value: Expandable<T>): T | null {
  return value && typeof value === "object" ? value : null;
}

/** Unix seconds -> Date (null stays null). */
export function fromUnix(seconds: number | null | undefined): Date | null {
  return typeof seconds === "number" ? new Date(seconds * 1000) : null;
}

/** `value` when it is one of `allowed`, else null (Stripe enums are open-ended strings). */
function pick<T extends string>(value: string | null | undefined, allowed: readonly T[]): T | null {
  return allowed.find((a) => a === value) ?? null;
}

function metadataOf(value: Stripe.Metadata | null | undefined): Record<string, string> {
  return value ? { ...value } : {};
}

// ------------------------------------------------------------- bookings

/** Stripe statement descriptor rules: max 22 chars, no < > \ ' " *. */
export function cleanDescriptor(value: string | null | undefined, max = 22): string | undefined {
  if (!value) return undefined;
  const cleaned = value
    .replace(/[<>\\'"*]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  // Stripe requires at least one letter.
  return /[a-z]/i.test(cleaned) ? cleaned : undefined;
}

export function mapIntentStatus(status: Stripe.PaymentIntent.Status): HoldStatus {
  switch (status) {
    case "requires_payment_method":
    case "requires_confirmation":
      return "requires_payment_method";
    case "requires_action":
    case "processing":
      return "requires_action";
    case "requires_capture":
      return "authorized";
    case "succeeded":
      return "captured";
    case "canceled":
      return "canceled";
    default:
      return "failed";
  }
}

export function holdInfoFromIntent(intent: Stripe.PaymentIntent): HoldInfo {
  const charge = expanded(intent.latest_charge);
  const card = charge?.payment_method_details?.card ?? null;
  const status = mapIntentStatus(intent.status);
  return {
    status,
    amountCents: intent.amount,
    cardBrand: card?.brand ?? null,
    cardLast4: card?.last4 ?? null,
    captureBefore: card?.capture_before ? new Date(card.capture_before * 1000).toISOString() : null,
    declineMessage: status === "requires_payment_method" ? (intent.last_payment_error?.message ?? null) : null,
  };
}

// --------------------------------------------------------------- Connect

export function accountStatusFromV1(account: Stripe.Account): ConnectedAccountStatus {
  return {
    chargesEnabled: Boolean(account.charges_enabled),
    detailsSubmitted: Boolean(account.details_submitted),
    payoutsEnabled: Boolean(account.payouts_enabled),
    requirementsDue: [...(account.requirements?.currently_due ?? []), ...(account.requirements?.past_due ?? [])].filter(
      (v, i, all) => all.indexOf(v) === i,
    ),
    disabledReason: account.requirements?.disabled_reason ?? null,
    country: account.country ? account.country.toUpperCase() : null,
    defaultCurrency: account.default_currency ? account.default_currency.toLowerCase() : null,
  };
}

// ---------------------------------------------------------------- ledger

/** A PaymentIntent's ledger status (the ledger_status enum). */
export function ledgerStatusFromIntent(intent: Pick<Stripe.PaymentIntent, "status" | "last_payment_error">): LedgerStatus {
  switch (intent.status) {
    case "requires_payment_method":
      return intent.last_payment_error ? "failed" : "pending";
    case "requires_confirmation":
    case "processing":
      return "pending";
    case "requires_action":
      return "requires_action";
    case "requires_capture":
      return "authorized";
    case "succeeded":
      return "succeeded";
    case "canceled":
      return "canceled";
    default:
      return "pending";
  }
}

/** Facts the adapter looks up with extra calls; the mapper can't see them on the intent. */
export interface PaymentExtras {
  /** Invoice that created the payment (memberships), from invoicePayments.list. */
  invoiceId?: string | null;
  /** Platform application fee's amount_refunded. */
  applicationFeeRefundedCents?: number;
  /** Latest dispute status, from disputes.list. */
  disputeStatus?: string | null;
}

/** Stripe's processing fee on a balance transaction (fee_details type "stripe_fee"). */
export function stripeFeeFrom(bt: Stripe.BalanceTransaction): number {
  return bt.fee_details.filter((f) => f.type === "stripe_fee").reduce((sum, f) => sum + f.amount, 0);
}

/** Application fee on a balance transaction (fee_details type "application_fee"). */
export function applicationFeeFrom(bt: Stripe.BalanceTransaction): number {
  return bt.fee_details.filter((f) => f.type === "application_fee").reduce((sum, f) => sum + f.amount, 0);
}

function chargeFacts(charge: Stripe.Charge | null, extras: PaymentExtras) {
  const bt = expanded(charge?.balance_transaction);
  const card = charge?.payment_method_details?.card ?? null;
  return {
    stripeFeeCents: bt ? stripeFeeFrom(bt) : null,
    netCents: bt ? bt.net : null,
    settlementCurrency: bt ? bt.currency : null,
    cardBrand: card?.brand ?? null,
    cardLast4: card?.last4 ?? null,
    receiptUrl: charge?.receipt_url ?? null,
    disputeStatus: extras.disputeStatus !== undefined ? extras.disputeStatus : charge?.disputed ? "disputed" : null,
  };
}

/**
 * PaymentIntent -> PaymentDetails. Pass the intent with
 * `latest_charge.balance_transaction` expanded for fees and net; an
 * unexpanded intent maps with those left null.
 */
export function paymentDetailsFromIntent(intent: Stripe.PaymentIntent, extras: PaymentExtras = {}): PaymentDetails {
  const charge = expanded(intent.latest_charge);
  const error = intent.last_payment_error;
  return {
    paymentIntentId: intent.id,
    status: ledgerStatusFromIntent(intent),
    currency: intent.currency,
    amountCents: intent.amount,
    amountCapturedCents: charge ? charge.amount_captured : intent.amount_received,
    amountRefundedCents: charge?.amount_refunded ?? 0,
    applicationFeeCents: charge?.application_fee_amount ?? intent.application_fee_amount ?? null,
    applicationFeeRefundedCents: extras.applicationFeeRefundedCents ?? 0,
    chargeId: idOf(intent.latest_charge),
    invoiceId: extras.invoiceId ?? null,
    customerId: idOf(intent.customer),
    failureCode: error ? (error.decline_code ?? error.code ?? null) : charge?.status === "failed" ? charge.failure_code : null,
    failureMessage: error ? (error.message ?? null) : charge?.status === "failed" ? charge.failure_message : null,
    description: intent.description,
    metadata: metadataOf(intent.metadata),
    createdAt: new Date(intent.created * 1000),
    livemode: intent.livemode,
    ...chargeFacts(charge, extras),
  };
}

/**
 * Charge -> PaymentDetails, for a charge event whose PaymentIntent can no
 * longer be read (the embedded charge is all we have).
 */
export function paymentDetailsFromCharge(charge: Stripe.Charge, extras: PaymentExtras = {}): PaymentDetails | null {
  const paymentIntentId = idOf(charge.payment_intent);
  if (!paymentIntentId) return null;
  let status: LedgerStatus;
  if (charge.status === "failed") status = "failed";
  else if (charge.status === "pending") status = "pending";
  else if (charge.captured) status = "succeeded";
  else status = charge.refunded ? "canceled" : "authorized";
  return {
    paymentIntentId,
    status,
    currency: charge.currency,
    amountCents: charge.amount,
    amountCapturedCents: charge.amount_captured,
    amountRefundedCents: charge.amount_refunded,
    applicationFeeCents: charge.application_fee_amount ?? null,
    applicationFeeRefundedCents: extras.applicationFeeRefundedCents ?? 0,
    chargeId: charge.id,
    invoiceId: extras.invoiceId ?? null,
    customerId: idOf(charge.customer),
    failureCode: charge.failure_code,
    failureMessage: charge.failure_message,
    description: charge.description,
    metadata: metadataOf(charge.metadata),
    createdAt: new Date(charge.created * 1000),
    livemode: charge.livemode,
    ...chargeFacts(charge, extras),
  };
}

const REFUND_STATUSES: readonly RefundStatus[] = ["pending", "requires_action", "succeeded", "failed", "canceled"];

export function refundInfoFromStripe(refund: Stripe.Refund): RefundInfo {
  const status = REFUND_STATUSES.find((s) => s === refund.status) ?? "pending";
  return {
    refundId: refund.id,
    paymentIntentId: idOf(refund.payment_intent),
    chargeId: idOf(refund.charge),
    amountCents: refund.amount,
    currency: refund.currency,
    status,
    reason: refund.reason ?? null,
    failureReason: refund.failure_reason ?? null,
    metadata: metadataOf(refund.metadata),
    createdAt: new Date(refund.created * 1000),
  };
}

export function disputeInfoFromStripe(dispute: Stripe.Dispute): DisputeInfo {
  return {
    disputeId: dispute.id,
    chargeId: idOf(dispute.charge),
    paymentIntentId: idOf(dispute.payment_intent),
    amountCents: dispute.amount,
    currency: dispute.currency,
    reason: dispute.reason || null,
    status: dispute.status,
    evidenceDueBy: fromUnix(dispute.evidence_details?.due_by),
    createdAt: new Date(dispute.created * 1000),
  };
}

const PAYOUT_STATUSES: readonly PayoutStatus[] = ["pending", "in_transit", "paid", "failed", "canceled"];

export function payoutInfoFromStripe(payout: Stripe.Payout): PayoutInfo {
  return {
    payoutId: payout.id,
    amountCents: payout.amount,
    currency: payout.currency,
    status: PAYOUT_STATUSES.find((s) => s === payout.status) ?? "pending",
    arrivalDate: fromUnix(payout.arrival_date),
    method: payout.method || null,
    automatic: Boolean(payout.automatic),
    failureCode: payout.failure_code,
    failureMessage: payout.failure_message,
    createdAt: new Date(payout.created * 1000),
  };
}

// ----------------------------------------------------------- memberships

export function checkoutInfoFromStripe(session: Stripe.Checkout.Session): CheckoutSessionInfo {
  const status = pick(session.status, ["complete", "expired"] as const) ?? "open";
  const paymentStatus = pick(session.payment_status, ["paid", "no_payment_required"] as const) ?? "unpaid";
  const mode = pick(session.mode, ["subscription", "setup"] as const) ?? "payment";
  return {
    sessionId: session.id,
    status,
    paymentStatus,
    mode,
    customerId: idOf(session.customer),
    subscriptionId: idOf(session.subscription),
    paymentIntentId: idOf(session.payment_intent),
    clientReferenceId: session.client_reference_id,
    metadata: metadataOf(session.metadata),
    url: session.url,
  };
}

const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "paused",
  "canceled",
];

/**
 * Subscription -> SubscriptionInfo. The billing period lives on the
 * subscription item (not the subscription) in this API version. Under
 * billing_mode "flexible" a pending cancel-at-period-end can show up as
 * `cancel_at` with `cancel_at_period_end: false`, so either counts.
 */
export function subscriptionInfoFromStripe(sub: Stripe.Subscription): SubscriptionInfo {
  const item = sub.items?.data?.[0];
  return {
    subscriptionId: sub.id,
    customerId: idOf(sub.customer),
    // Unknown future statuses grant nothing until mapped.
    status: SUBSCRIPTION_STATUSES.find((s) => s === sub.status) ?? "incomplete",
    priceId: item?.price?.id ?? null,
    currentPeriodStart: fromUnix(item?.current_period_start),
    currentPeriodEnd: fromUnix(item?.current_period_end),
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end) || (sub.cancel_at != null && sub.ended_at == null),
    canceledAt: fromUnix(sub.canceled_at),
    endedAt: fromUnix(sub.ended_at),
    latestInvoiceId: idOf(sub.latest_invoice),
    metadata: metadataOf(sub.metadata),
  };
}

/** The PaymentIntent behind an invoice (needs `expand: ["payments"]`): the default payment, else the newest. */
export function invoicePaymentIntentId(invoice: Stripe.Invoice): string | null {
  const entries = (invoice.payments?.data ?? []).filter((p) => p.payment?.type === "payment_intent" && p.payment.payment_intent);
  const chosen = entries.find((p) => p.is_default) ?? entries[0];
  return chosen ? idOf(chosen.payment.payment_intent) : null;
}

const INVOICE_STATUSES: readonly InvoiceInfo["status"][] = ["draft", "open", "paid", "uncollectible", "void"];

/**
 * Invoice -> InvoiceInfo. The period is the subscription line's service
 * period when there is one: Stripe's invoice-level period_start/period_end
 * look back one period on subscription invoices.
 */
export function invoiceInfoFromStripe(invoice: Stripe.Invoice, extras: { lastPaymentError?: string | null } = {}): InvoiceInfo {
  const line = invoice.lines?.data?.find((l) => l.parent?.type === "subscription_item_details") ?? invoice.lines?.data?.[0];
  return {
    invoiceId: invoice.id,
    subscriptionId: idOf(invoice.parent?.subscription_details?.subscription),
    customerId: idOf(invoice.customer),
    status: INVOICE_STATUSES.find((s) => s === invoice.status) ?? "draft",
    amountDueCents: invoice.amount_due,
    amountPaidCents: invoice.amount_paid,
    currency: invoice.currency,
    paymentIntentId: invoicePaymentIntentId(invoice),
    hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
    attemptCount: invoice.attempt_count ?? 0,
    nextPaymentAttempt: fromUnix(invoice.next_payment_attempt),
    billingReason: invoice.billing_reason ?? null,
    lastPaymentError: extras.lastPaymentError ?? invoice.last_finalization_error?.message ?? null,
    periodStart: fromUnix(line?.period?.start ?? invoice.period_start),
    periodEnd: fromUnix(line?.period?.end ?? invoice.period_end),
    createdAt: new Date(invoice.created * 1000),
  };
}
