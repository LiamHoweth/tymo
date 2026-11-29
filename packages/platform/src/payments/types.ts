/**
 * Payment provider contract. Tymo uses Stripe Connect direct charges on the
 * facility's own connected account: bookings are manual-capture
 * PaymentIntents (hold at request, capture on approval) with Tymo's fee as
 * application_fee_amount; memberships are Stripe Billing subscriptions on
 * the connected account (hosted Checkout + Billing Portal) with Tymo's fee
 * as application_fee_percent. Every mutating call takes an idempotency key.
 *
 * Two implementations: ./stripe.ts (+ ./stripe-billing.ts) and the in-process
 * fake (./fake.ts + ./fake-billing.ts) used for local dev, tests and the
 * public demo. See docs/payments/PAYMENT_ARCHITECTURE.md.
 */

export type HoldStatus =
  | "requires_payment_method" // created, customer hasn't entered a card
  | "requires_action" // 3DS or similar in progress
  | "authorized" // held, ready to capture
  | "captured"
  | "canceled"
  | "failed";

export interface CreateHoldArgs {
  stripeAccountId: string | null;
  amountCents: number;
  currency: string;
  applicationFeeCents: number;
  description: string; // "N1A · Sat Dec 5, 10:00–11:30 AM CT"
  statementDescriptorSuffix?: string;
  receiptEmail?: string;
  metadata: Record<string, string>; // tenant_id, booking_id
  idempotencyKey: string;
}

export interface HoldInfo {
  status: HoldStatus;
  amountCents: number;
  cardBrand: string | null;
  cardLast4: string | null;
  /** When the issuer's authorization expires (Stripe capture_before). */
  captureBefore: string | null;
  declineMessage: string | null;
}

export type CaptureResult = { ok: true; amountCapturedCents: number } | { ok: false; reason: string };
export type RefundResult = { ok: true; refundId: string; amountRefundedCents: number } | { ok: false; reason: string };

export interface ConnectedAccountStatus {
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
  payoutsEnabled: boolean;
  /** Stripe requirement ids currently or past due ("external_account", ...). */
  requirementsDue: string[];
  /** Stripe's requirements.disabled_reason, when charges or payouts are paused. */
  disabledReason?: string | null;
  /** ISO 3166-1 alpha-2 (upper case) when known. */
  country?: string | null;
  /** Default settlement currency (lower case) when known. */
  defaultCurrency?: string | null;
}

// ------------------------------------------------------------ ledger shapes
//
// Normalized snapshots of Stripe objects. The Stripe adapter maps API
// objects to these; the fake builds them directly. The sync layer
// (./sync.ts, ./sync-billing.ts) only ever sees these shapes.

/** A payment's normalized state (matches the ledger_status enum). */
export type LedgerStatus = "pending" | "requires_action" | "authorized" | "succeeded" | "failed" | "canceled";
export type RefundStatus = "pending" | "requires_action" | "succeeded" | "failed" | "canceled";
export type PayoutStatus = "pending" | "in_transit" | "paid" | "failed" | "canceled";
export type BillingInterval = "week" | "month" | "year";
/** Stripe subscription statuses (matches membership_status minus Tymo's pending/expired). */
export type SubscriptionStatus =
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "active"
  | "past_due"
  | "unpaid"
  | "paused"
  | "canceled";

/** One PaymentIntent with its latest charge and balance transaction. */
export interface PaymentDetails {
  paymentIntentId: string;
  status: LedgerStatus;
  currency: string;
  amountCents: number;
  amountCapturedCents: number;
  amountRefundedCents: number;
  /** application_fee_amount on the charge/intent; null when none. */
  applicationFeeCents: number | null;
  /** Application fee returned by refunds so far (0 when unknown). */
  applicationFeeRefundedCents: number;
  /** Stripe processing fee (balance_transaction.fee_details type stripe_fee); null until available. */
  stripeFeeCents: number | null;
  /** balance_transaction.net for the charge; null until available. */
  netCents: number | null;
  settlementCurrency: string | null;
  chargeId: string | null;
  /** Invoice that created this payment (memberships), when known. */
  invoiceId: string | null;
  customerId: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  receiptUrl: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  /** Latest dispute status on the charge, null when never disputed. */
  disputeStatus: string | null;
  description: string | null;
  metadata: Record<string, string>;
  createdAt: Date;
  livemode: boolean;
}

export interface RefundInfo {
  refundId: string;
  paymentIntentId: string | null;
  chargeId: string | null;
  amountCents: number;
  currency: string;
  status: RefundStatus;
  reason: string | null;
  failureReason: string | null;
  metadata: Record<string, string>;
  createdAt: Date;
}

export interface DisputeInfo {
  disputeId: string;
  chargeId: string | null;
  paymentIntentId: string | null;
  amountCents: number;
  currency: string;
  reason: string | null;
  /** Stripe dispute status, kept verbatim. */
  status: string;
  evidenceDueBy: Date | null;
  createdAt: Date;
}

export interface PayoutInfo {
  payoutId: string;
  amountCents: number;
  currency: string;
  status: PayoutStatus;
  arrivalDate: Date | null;
  method: string | null;
  automatic: boolean;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: Date;
}

export interface CheckoutSessionInfo {
  sessionId: string;
  status: "open" | "complete" | "expired";
  paymentStatus: "paid" | "unpaid" | "no_payment_required";
  mode: "subscription" | "payment" | "setup";
  customerId: string | null;
  subscriptionId: string | null;
  paymentIntentId: string | null;
  clientReferenceId: string | null;
  metadata: Record<string, string>;
  url: string | null;
}

export interface SubscriptionInfo {
  subscriptionId: string;
  customerId: string | null;
  status: SubscriptionStatus;
  priceId: string | null;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: Date | null;
  endedAt: Date | null;
  latestInvoiceId: string | null;
  metadata: Record<string, string>;
}

export interface InvoiceInfo {
  invoiceId: string;
  subscriptionId: string | null;
  customerId: string | null;
  status: "draft" | "open" | "paid" | "uncollectible" | "void";
  amountDueCents: number;
  amountPaidCents: number;
  currency: string;
  paymentIntentId: string | null;
  hostedInvoiceUrl: string | null;
  attemptCount: number;
  nextPaymentAttempt: Date | null;
  /** subscription_create, subscription_cycle, manual, ... */
  billingReason: string | null;
  lastPaymentError: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  createdAt: Date;
}

/**
 * A normalized provider event. `observedAt` is the instant of the snapshot
 * it carries (the re-fetch time when the adapter re-reads the object from
 * Stripe, else Stripe's event.created). Sync never lets an older snapshot
 * overwrite a newer one.
 */
export type PaymentEvent = {
  eventId: string;
  /** Raw provider event type, e.g. "payment_intent.succeeded". */
  sourceType: string;
  /** Connected account the event belongs to (null for platform events). */
  accountId: string | null;
  observedAt: Date;
  livemode: boolean;
} & (
  | { kind: "account"; account: ConnectedAccountStatus & { accountId: string } }
  | { kind: "payment"; payment: PaymentDetails }
  | { kind: "refund"; refund: RefundInfo }
  | { kind: "dispute"; dispute: DisputeInfo }
  | { kind: "payout"; payout: PayoutInfo }
  | { kind: "checkout"; session: CheckoutSessionInfo }
  | { kind: "subscription"; subscription: SubscriptionInfo }
  | { kind: "invoice"; invoice: InvoiceInfo }
  | { kind: "ignored" }
);

// --------------------------------------------------------- provider methods

export interface EnsurePlanPriceArgs {
  stripeAccountId: string | null;
  /** Tymo membership_plans.id (stored in Stripe metadata). */
  planId: string;
  tenantId: string;
  /** Existing product to add the price to, if any. */
  productId: string | null;
  name: string;
  description: string | null;
  unitAmountCents: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  idempotencyKey: string;
}

export interface SubscriptionCheckoutArgs {
  stripeAccountId: string | null;
  priceId: string;
  /** Tymo's cut as a percent with up to 2 decimals (200 bps = 2). */
  applicationFeePercent: number;
  customerEmail: string;
  /** Must contain {CHECKOUT_SESSION_ID} for Stripe; the fake substitutes it too. */
  successUrl: string;
  cancelUrl: string;
  /** tenant_id, membership_id, plan_id. Copied to the subscription's metadata. */
  metadata: Record<string, string>;
  /** Tymo memberships.id. */
  clientReferenceId: string;
  idempotencyKey: string;
  /** BCP 47 locale for the hosted page, e.g. "en" or "auto". */
  locale?: string;
}

export interface PaymentProvider {
  readonly mode: "stripe" | "fake";

  // ---- bookings: manual-capture holds (unchanged contract)

  /** Create a manual-capture payment. Stripe returns a client secret for the Payment Element. */
  createHold(args: CreateHoldArgs): Promise<{ paymentIntentId: string; clientSecret: string | null }>;

  /** Current state of a payment (used at Send request to verify the card was authorized). */
  getHold(args: { stripeAccountId: string | null; paymentIntentId: string }): Promise<HoldInfo>;

  /**
   * Fake mode only: simulate the customer confirming the card in the browser.
   * Card 4000 0000 0000 0002 declines; anything else with 12+ digits succeeds.
   */
  simulateConfirm?(args: { paymentIntentId: string; cardNumber: string }): Promise<HoldInfo>;

  capture(args: { stripeAccountId: string | null; paymentIntentId: string; idempotencyKey: string }): Promise<CaptureResult>;

  /** Release a hold (decline, expiry, abandoned checkout). Safe to call twice. */
  cancel(args: { stripeAccountId: string | null; paymentIntentId: string; idempotencyKey: string }): Promise<void>;

  /** Refund a captured payment (bookings and membership invoices alike). */
  refund(args: {
    stripeAccountId: string | null;
    paymentIntentId: string;
    amountCents: number;
    refundApplicationFee: boolean;
    idempotencyKey: string;
    /** Stored on the Stripe refund (tenant_id, initiated_by, ...). */
    metadata?: Record<string, string>;
  }): Promise<RefundResult>;

  // ---- Connect onboarding (owner, from Settings / first-run)

  createConnectedAccount(args: {
    tenantId: string;
    legalName: string;
    email: string | null;
    websiteUrl: string;
    statementDescriptor: string | null;
    /** ISO 3166-1 alpha-2; defaults to "US". */
    country?: string;
    /** ISO 4217 lower case; defaults to "usd". */
    currency?: string;
  }): Promise<{ stripeAccountId: string }>;
  createOnboardingLink(args: { stripeAccountId: string; refreshUrl: string; returnUrl: string }): Promise<{ url: string }>;
  getAccountStatus(args: { stripeAccountId: string }): Promise<ConnectedAccountStatus>;
  /** Register the company website domain for Apple Pay / Google Pay on the connected account. Idempotent. */
  registerWalletDomain(args: { stripeAccountId: string; domain: string }): Promise<{ ok: boolean; message?: string }>;

  // ---- finance: ledger snapshots for sync and reconciliation

  getPaymentDetails(args: { stripeAccountId: string | null; paymentIntentId: string }): Promise<PaymentDetails>;
  /** Most recent PaymentIntents created after `createdAfter`, newest first. */
  listPayments(args: { stripeAccountId: string | null; createdAfter: Date; limit: number }): Promise<PaymentDetails[]>;
  listPayouts(args: { stripeAccountId: string | null; limit: number }): Promise<PayoutInfo[]>;

  // ---- memberships: Stripe Billing on the connected account

  /** Create the plan's Product (once) and a Price for its current amount/interval. */
  ensurePlanPrice(args: EnsurePlanPriceArgs): Promise<{ productId: string; priceId: string }>;
  /** Stop offering an old price (existing subscribers keep it). Safe to call twice. */
  archivePrice(args: { stripeAccountId: string | null; priceId: string }): Promise<void>;
  createSubscriptionCheckout(args: SubscriptionCheckoutArgs): Promise<{ sessionId: string; url: string }>;
  getCheckoutSession(args: { stripeAccountId: string | null; sessionId: string }): Promise<CheckoutSessionInfo>;
  getSubscription(args: { stripeAccountId: string | null; subscriptionId: string }): Promise<SubscriptionInfo>;
  getInvoice(args: { stripeAccountId: string | null; invoiceId: string }): Promise<InvoiceInfo>;
  /** Cancel at period end (true) or undo that (false). */
  setCancelAtPeriodEnd(args: {
    stripeAccountId: string | null;
    subscriptionId: string;
    cancelAtPeriodEnd: boolean;
    idempotencyKey: string;
  }): Promise<SubscriptionInfo>;
  /** End the subscription immediately (no proration refund). */
  cancelSubscriptionNow(args: { stripeAccountId: string | null; subscriptionId: string; idempotencyKey: string }): Promise<SubscriptionInfo>;
  /** Create (or reuse when existingId is set) the Billing Portal configuration on the connected account. */
  ensurePortalConfiguration(args: {
    stripeAccountId: string | null;
    existingId: string | null;
    businessName: string;
    returnUrl: string;
  }): Promise<{ configurationId: string }>;
  /** Hosted Billing Portal: update card, see invoices, cancel at period end. */
  createPortalSession(args: {
    stripeAccountId: string | null;
    customerId: string;
    returnUrl: string;
    configurationId: string | null;
  }): Promise<{ url: string }>;
}
