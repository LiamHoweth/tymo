/**
 * Payment, finance and membership DTOs shared by the engine
 * (packages/company/src/finance.ts, memberships.ts) and the apps.
 * Instants are ISO 8601 UTC strings; "*Local" strings are already formatted
 * in the facility's time zone. Money is integer minor units plus an ISO
 * 4217 currency code (lower case).
 */

export type Tone = "good" | "waiting" | "bad" | "neutral";

// ------------------------------------------------------------------ finance

export type FinancePeriodPreset = "this_month" | "last_month" | "last_30_days" | "this_year" | "custom";

export interface FinancePeriodInput {
  preset?: FinancePeriodPreset;
  /** Facility-local dates, YYYY-MM-DD, inclusive (custom only). */
  from?: string;
  to?: string;
}

export interface TransactionListItem {
  id: string;
  occurredAt: string;
  /** "Nov 28, 4:05 PM" */
  occurredLocal: string;
  kind: "booking" | "membership";
  /** "N1A · Sat Dec 5, 10:00 AM" or "Adult monthly · renewal" */
  description: string;
  customerName: string | null;
  customerEmail: string | null;
  amountCents: number;
  amountRefundedCents: number;
  currency: string;
  /** "Paid", "Held", "Pending", "Failed", "Released", "Refunded", "Partly refunded", "Disputed" */
  statusLabel: string;
  statusTone: Tone;
  /** "Visa ending 4242" */
  cardLabel: string | null;
  bookingId: string | null;
  membershipId: string | null;
}

export interface TransactionFilters {
  /** Matches customer name or email, card last 4, description, or a Stripe id. */
  q?: string;
  kind?: "booking" | "membership";
  status?: "succeeded" | "authorized" | "pending" | "failed" | "canceled" | "refunded" | "disputed";
  /** Facility-local dates, YYYY-MM-DD, inclusive. */
  from?: string;
  to?: string;
  /** 1-based. */
  page?: number;
  /** Default 25, max 100. */
  pageSize?: number;
}

export interface TransactionPage {
  items: TransactionListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface RefundListItem {
  id: string;
  amountCents: number;
  currency: string;
  /** "Refunded", "Pending", "Failed", "Canceled" */
  statusLabel: string;
  statusTone: Tone;
  occurredLocal: string;
  /** Staff member who refunded in Tymo; null when made in Stripe. */
  byName: string | null;
  reason: string | null;
}

export interface DisputeListItem {
  id: string;
  transactionId: string | null;
  customerName: string | null;
  amountCents: number;
  currency: string;
  /** "Fraudulent", "Product not received", ... */
  reasonLabel: string;
  /** "Needs response", "Under review", "Won", "Lost", ... */
  statusLabel: string;
  statusTone: Tone;
  needsResponse: boolean;
  evidenceDueLocal: string | null;
  openedLocal: string;
}

export interface PayoutListItem {
  id: string;
  amountCents: number;
  currency: string;
  /** "Paid", "In transit", "Pending", "Failed", "Canceled" */
  statusLabel: string;
  statusTone: Tone;
  /** Expected or actual arrival date: "Dec 2" */
  arrivalLocal: string | null;
  createdLocal: string;
  failureMessage: string | null;
}

export interface RenewalItem {
  membershipId: string;
  memberName: string;
  planName: string;
  amountCents: number;
  currency: string;
  /** "Dec 3" */
  renewsLocal: string;
  renewsAt: string;
}

export interface TransactionDetail extends TransactionListItem {
  applicationFeeCents: number | null;
  applicationFeeRefundedCents: number;
  /** Stripe processing fee; null until Stripe reports it. */
  stripeFeeCents: number | null;
  netCents: number | null;
  settlementCurrency: string | null;
  failureMessage: string | null;
  receiptUrl: string | null;
  disputeStatus: string | null;
  stripePaymentIntentId: string | null;
  refunds: RefundListItem[];
  disputes: DisputeListItem[];
  /** Captured minus refunded; 0 unless the payment succeeded. */
  refundableCents: number;
  /** True when this viewer may refund this payment here (bookings refund through Cancel). */
  canRefund: boolean;
  /** Why it can't be refunded here, in words; null when it can. */
  refundNote: string | null;
  /** Deep link into the facility's Stripe Dashboard, when connected. */
  stripeDashboardUrl: string | null;
}

export interface FinanceSummary {
  mode: "stripe" | "fake";
  /** Facility currency; totals below only include payments in this currency. */
  currency: string;
  /** Other currencies found in the period (excluded from totals). */
  otherCurrencies: string[];
  period: { preset: FinancePeriodPreset; from: string; to: string; label: string };
  /** Captured payments in the period. */
  grossCents: number;
  paymentCount: number;
  bookingGrossCents: number;
  membershipGrossCents: number;
  /** Refunds that succeeded in the period. */
  refundedCents: number;
  /** Stripe processing fees (actual where reported, estimated otherwise). */
  processingFeeCents: number;
  processingFeesEstimated: boolean;
  /** Tymo's fees net of fees returned by refunds. */
  platformFeeCents: number;
  /** gross - refunds - processing fees - platform fees. */
  netCents: number;
  /** Members whose membership is active, trialing or past due. */
  activeMembers: number;
  /** Monthly recurring revenue from active and trialing memberships. */
  mrrCents: number;
  outstanding: {
    /** Card holds waiting for staff approval. */
    heldCents: number;
    heldCount: number;
    /** Memberships with a failed renewal still being retried. */
    pastDueCents: number;
    pastDueCount: number;
  };
  failedPayments: { count: number; recent: TransactionListItem[] };
  upcomingRenewals: RenewalItem[];
  disputes: { openCount: number; openCents: number; items: DisputeListItem[] };
  payouts: { inTransitCents: number; recent: PayoutListItem[] };
  payoutsReady: boolean;
  /** Last time Tymo's records were checked against Stripe. */
  lastSyncedAt: string | null;
}

export interface ConnectStatusView {
  mode: "stripe" | "fake";
  connected: boolean;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  statusLabel: "Connected" | "Needs details" | "Under review" | "Restricted" | "Not connected";
  statusTone: Tone;
  /** Requirements in words: "Bank account for payouts", "Business tax ID". */
  requirementsDue: string[];
  /** Why Stripe paused charges or payouts, in words. */
  disabledReason: string | null;
  country: string;
  currency: string;
  /** "2% per payment", "2% + $0.30 per payment", "No Tymo fee" */
  feeLabel: string;
  /** Apple Pay / Google Pay domain registered. */
  walletsReady: boolean;
  lastSyncedAt: string | null;
  /** Facility's own Stripe Dashboard. */
  dashboardUrl: string | null;
}

export type RefundInput = {
  transactionId: string;
  amount: "full" | { cents: number };
  reason?: string;
};

export type FinanceErrorCode = "forbidden" | "invalid" | "not_found" | "payment_error" | "rate_limited" | "conflict" | "unavailable";

export type FinanceActionResult = { ok: true; message: string } | { ok: false; error: FinanceErrorCode; message: string };

// -------------------------------------------------------------- memberships

export type BillingInterval = "week" | "month" | "year";

export type MembershipStatus =
  | "pending"
  | "expired"
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "active"
  | "past_due"
  | "unpaid"
  | "paused"
  | "canceled";

export interface MembershipPlanView {
  id: string;
  name: string;
  description: string | null;
  priceCents: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  /** "$49/month" */
  priceLabel: string;
  active: boolean;
  /** Members on this plan that are active, trialing or past due. */
  memberCount: number;
}

export interface PlanInput {
  name: string;
  description?: string | null;
  priceCents: number;
  interval: BillingInterval;
  intervalCount?: number;
  active?: boolean;
}

export interface MembershipFilters {
  q?: string;
  status?: "all" | "active" | "past_due" | "canceled" | "pending";
  page?: number;
  pageSize?: number;
}

export interface MembershipListItem {
  id: string;
  memberName: string;
  memberEmail: string;
  planName: string;
  priceLabel: string;
  status: MembershipStatus;
  /** "Active", "Payment failed", "Cancels Dec 31", "Cancelled", "Waiting for payment", "Checkout expired" */
  statusLabel: string;
  statusTone: Tone;
  renewsLocal: string | null;
  endsLocal: string | null;
  cancelAtPeriodEnd: boolean;
  startedLocal: string;
}

export interface MembershipPage {
  items: MembershipListItem[];
  total: number;
  page: number;
  pageSize: number;
  counts: { active: number; past_due: number; canceled: number; pending: number };
}

export interface MembershipDetail extends MembershipListItem {
  planId: string;
  memberPhone: string;
  currentPeriodStartLocal: string | null;
  currentPeriodEndLocal: string | null;
  lastPaymentError: string | null;
  payments: TransactionListItem[];
  /** Owner may cancel/resume. */
  canManage: boolean;
  /** Fake payments only (demo): owner can simulate a renewal. */
  canSimulate: boolean;
  stripeDashboardUrl: string | null;
  history: { whenLocal: string; text: string }[];
}

export interface PublicPlan {
  id: string;
  name: string;
  description: string | null;
  priceCents: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  priceLabel: string;
}

export interface StartMembershipInput {
  planId: string;
  name: string;
  email: string;
  phone: string;
  acceptTerms: boolean;
}

export type StartMembershipResult =
  | { ok: true; url: string; membershipToken: string }
  | {
      ok: false;
      error: "not_found" | "invalid" | "not_available" | "rate_limited" | "payment_error";
      message: string;
      fieldErrors?: Partial<Record<"name" | "email" | "phone" | "acceptTerms" | "planId", string>>;
    };

export interface PublicMembershipView {
  facility: { name: string; slug: string; contactPhone: string | null; contactEmail: string | null };
  status: MembershipStatus;
  /** "Active", "Confirming payment", "Payment failed", "Cancels Dec 31", "Cancelled", "Checkout expired" */
  statusLabel: string;
  statusTone: Tone;
  /** One-line headline for the page, e.g. "You're a member." */
  headline: string;
  /** Supporting sentence, e.g. "Renews Dec 28 for $49.00." */
  detail: string;
  planName: string;
  priceLabel: string;
  memberName: string;
  memberEmail: string;
  renewsLocal: string | null;
  endsLocal: string | null;
  cancelAtPeriodEnd: boolean;
  /** Payment not confirmed by the server yet: the page should re-check shortly. */
  confirming: boolean;
  /** Billing portal available (card update, invoices, cancel). */
  canManageBilling: boolean;
  /** Renewal failed: ask the member to update their card. */
  needsPaymentUpdate: boolean;
}

export interface FakeCheckoutView {
  sessionId: string;
  facilityName: string;
  planName: string;
  priceLabel: string;
  email: string;
  cancelUrl: string;
}
