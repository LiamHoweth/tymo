import { DateTime } from "luxon";
import { env } from "@tymo/shared/env";
import { fakeId, fakeOnce, fakeState, type FakeSession } from "./fake-state";
import { applicationFeeCents, estimatedStripeFeeCents } from "./fees";
import type {
  BillingInterval,
  CheckoutSessionInfo,
  InvoiceInfo,
  PaymentDetails,
  PaymentEvent,
  PaymentProvider,
  SubscriptionInfo,
} from "./types";

/**
 * The fake provider's Stripe Billing methods (plans, hosted checkout,
 * subscriptions, invoices, portal), built on ./fake-state.ts, plus helpers
 * that simulate checkout completion and renewals by producing normalized
 * PaymentEvents (the same shapes the Stripe adapter produces from
 * webhooks), so the sync layer is exercised exactly as in production.
 *
 * Each app process has its own fake state: company-web creates and pays
 * checkouts, company-services cancels and simulates renewals. Everything
 * here therefore tolerates ids it has never seen, synthesizing objects from
 * the arguments (or from a hint built from Tymo's database).
 *
 * Test cards on the fake hosted checkout:
 *   4242 4242 4242 4242  succeeds
 *   4000 0000 0000 0002  declined
 *   4000 0027 6000 3184  requires authentication (pass authenticated: true)
 *   4000 0000 0000 0341  succeeds now, later renewals fail
 */

type BillingMethods = Pick<
  PaymentProvider,
  | "ensurePlanPrice"
  | "archivePrice"
  | "createSubscriptionCheckout"
  | "getCheckoutSession"
  | "getSubscription"
  | "getInvoice"
  | "setCancelAtPeriodEnd"
  | "cancelSubscriptionNow"
  | "ensurePortalConfiguration"
  | "createPortalSession"
>;

export const FAKE_CARDS = {
  success: "4242424242424242",
  declined: "4000000000000002",
  authenticationRequired: "4000002760003184",
  renewalsFail: "4000000000000341",
} as const;

type StoredSubscription = SubscriptionInfo & { accountId: string | null };

/** Billing extras the shared state shape has no room for (survive hot reloads). */
interface BillingExtras {
  /** Subscriptions paid with the 0341 card: renewals fail. */
  failingRenewals: Set<string>;
  /** Successful completion results by session id (completing twice is a no-op). */
  completions: Map<string, FakeCheckoutResult>;
  /** Card used per subscription, for renewal payments. */
  cards: Map<string, { brand: string; last4: string }>;
}

const g = globalThis as Record<string, unknown>;
const extras = (g.__tymoFakeBillingExtras ??= {
  failingRenewals: new Set<string>(),
  completions: new Map<string, FakeCheckoutResult>(),
  cards: new Map<string, { brand: string; last4: string }>(),
}) as BillingExtras;

/** Add a billing interval in UTC, clamping to month end like Stripe's billing anchor. */
export function addBillingInterval(from: Date, interval: BillingInterval, count = 1): Date {
  const n = Math.max(1, Math.floor(count));
  const d = DateTime.fromJSDate(from, { zone: "utc" });
  const next = interval === "week" ? d.plus({ weeks: n }) : interval === "month" ? d.plus({ months: n }) : d.plus({ years: n });
  return next.toJSDate();
}

function cardBrand(digits: string): string {
  if (digits.startsWith("4")) return "visa";
  if (/^5[1-5]/.test(digits) || /^2[2-7]/.test(digits)) return "mastercard";
  if (/^3[47]/.test(digits)) return "amex";
  if (digits.startsWith("6")) return "discover";
  return "card";
}

const sessionInfo = (s: FakeSession): CheckoutSessionInfo => ({
  sessionId: s.sessionId,
  status: s.status,
  paymentStatus: s.paymentStatus,
  mode: s.mode,
  customerId: s.customerId,
  subscriptionId: s.subscriptionId,
  paymentIntentId: s.paymentIntentId,
  clientReferenceId: s.clientReferenceId,
  metadata: { ...s.metadata },
  url: s.url,
});

function subscriptionInfo(s: StoredSubscription): SubscriptionInfo {
  const { accountId, ...info } = s;
  void accountId;
  return { ...info, metadata: { ...info.metadata } };
}

function invoiceInfo(i: InvoiceInfo & { accountId: string | null }): InvoiceInfo {
  const { accountId, ...info } = i;
  void accountId;
  return { ...info };
}

/** An unknown subscription (another process or a restart created it), rebuilt from what the caller knows. */
function knownOrSynthesized(subscriptionId: string, accountId: string | null): StoredSubscription {
  let sub = fakeState.subscriptions.get(subscriptionId);
  if (!sub) {
    sub = {
      subscriptionId,
      accountId,
      customerId: null,
      status: "active",
      priceId: null,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      endedAt: null,
      latestInvoiceId: null,
      metadata: {},
    };
    fakeState.subscriptions.set(subscriptionId, sub);
  }
  return sub;
}

/**
 * Teach this process's fake about a subscription Tymo already knows (from
 * its database), so cancel/resume answers carry the real period. Does
 * nothing when the fake already has it.
 */
export function fakeRememberSubscription(sub: SubscriptionInfo & { accountId: string | null }): void {
  if (fakeState.subscriptions.has(sub.subscriptionId)) return;
  fakeState.subscriptions.set(sub.subscriptionId, { ...sub, metadata: { ...sub.metadata } });
}

function baseEvent(sourceType: string, accountId: string | null, observedAt: Date) {
  return { eventId: fakeId("evt"), sourceType, accountId, observedAt, livemode: false as const };
}

/**
 * The fake hosted checkout page lives on the tenant's own company website.
 * The provider only knows the success URL (`<company web>/book/<slug>/…`,
 * built from companyUrls), so take the site's base URL from it; fall back to
 * COMPANY_WEB_URL for a URL of any other shape.
 */
function fakeCheckoutUrl(sessionId: string, successUrl: string): string {
  const at = successUrl.indexOf("/book/");
  const base = at > 0 && /^https?:\/\//.test(successUrl) ? successUrl.slice(0, at) : env.companyWebUrl;
  return `${base}/pay/fake/${sessionId}`;
}

export const fakeBillingMethods: BillingMethods = {
  async ensurePlanPrice(args) {
    return fakeOnce(`price:${args.idempotencyKey}`, () => {
      const productId = args.productId ?? fakeId("prod");
      const priceId = fakeId("price");
      fakeState.prices.set(priceId, {
        id: priceId,
        productId,
        planId: args.planId,
        tenantId: args.tenantId,
        unitAmountCents: args.unitAmountCents,
        currency: args.currency,
        interval: args.interval,
        intervalCount: args.intervalCount,
        active: true,
      });
      return { productId, priceId };
    });
  },

  async archivePrice({ priceId }) {
    const price = fakeState.prices.get(priceId);
    if (price) price.active = false;
  },

  async createSubscriptionCheckout(args) {
    return fakeOnce(`subscription-checkout:${args.idempotencyKey}`, () => {
      const sessionId = fakeId("cs");
      const url = fakeCheckoutUrl(sessionId, args.successUrl);
      fakeState.sessions.set(sessionId, {
        sessionId,
        status: "open",
        paymentStatus: "unpaid",
        mode: "subscription",
        customerId: null,
        subscriptionId: null,
        paymentIntentId: null,
        clientReferenceId: args.clientReferenceId,
        metadata: { ...args.metadata },
        url,
        accountId: args.stripeAccountId,
        priceId: args.priceId,
        customerEmail: args.customerEmail,
        successUrl: args.successUrl.replace("{CHECKOUT_SESSION_ID}", sessionId),
        cancelUrl: args.cancelUrl,
        applicationFeePercent: args.applicationFeePercent,
      });
      return { sessionId, url };
    });
  },

  async getCheckoutSession({ sessionId }) {
    const s = fakeState.sessions.get(sessionId);
    if (!s) throw new Error(`No such checkout session: '${sessionId}'`);
    return sessionInfo(s);
  },

  async getSubscription({ subscriptionId }) {
    const s = fakeState.subscriptions.get(subscriptionId);
    if (!s) throw new Error(`No such subscription: '${subscriptionId}'`);
    return subscriptionInfo(s);
  },

  async getInvoice({ invoiceId }) {
    const i = fakeState.invoices.get(invoiceId);
    if (!i) throw new Error(`No such invoice: '${invoiceId}'`);
    return invoiceInfo(i);
  },

  async setCancelAtPeriodEnd({ stripeAccountId, subscriptionId, cancelAtPeriodEnd, idempotencyKey }) {
    return fakeOnce(`cancel-at-period-end:${idempotencyKey}`, () => {
      const sub = knownOrSynthesized(subscriptionId, stripeAccountId);
      if (sub.status !== "canceled" && sub.status !== "incomplete_expired") {
        sub.cancelAtPeriodEnd = cancelAtPeriodEnd;
        // Stripe records when the cancellation was requested and clears it on resume.
        sub.canceledAt = cancelAtPeriodEnd ? new Date() : null;
      }
      return subscriptionInfo(sub);
    });
  },

  async cancelSubscriptionNow({ stripeAccountId, subscriptionId, idempotencyKey }) {
    return fakeOnce(`cancel-now:${idempotencyKey}`, () => {
      const sub = knownOrSynthesized(subscriptionId, stripeAccountId);
      if (sub.status !== "canceled") {
        const now = new Date();
        sub.status = "canceled";
        sub.cancelAtPeriodEnd = false;
        sub.canceledAt = sub.canceledAt ?? now;
        sub.endedAt = now;
      }
      return subscriptionInfo(sub);
    });
  },

  async ensurePortalConfiguration({ existingId }) {
    return { configurationId: existingId ?? fakeId("bpc") };
  },

  async createPortalSession({ returnUrl }) {
    // No hosted portal in the demo: send the member back with a marker the page explains.
    return { url: `${returnUrl}${returnUrl.includes("?") ? "&" : "?"}portal=demo` };
  },
};

// ------------------------------------------------------------- simulations

/** What Tymo knows about a checkout, used when this process never saw the session. */
export interface FakeCheckoutHint {
  accountId: string | null;
  priceId: string | null;
  priceCents: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  applicationFeePercent: number;
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
  clientReferenceId: string;
  metadata: Record<string, string>;
}

export interface FakeCheckoutResult {
  ok: boolean;
  /** Events to apply with applyPaymentEvents (empty unless the payment succeeded). */
  events: PaymentEvent[];
  session: CheckoutSessionInfo & { successUrl: string; cancelUrl: string };
  /** The card needs authentication (3D Secure); retry with authenticated: true. */
  needsAction?: boolean;
  declineMessage?: string;
}

function sessionFromHint(sessionId: string, hint: FakeCheckoutHint): FakeSession {
  const s: FakeSession = {
    sessionId,
    status: "open",
    paymentStatus: "unpaid",
    mode: "subscription",
    customerId: null,
    subscriptionId: null,
    paymentIntentId: null,
    clientReferenceId: hint.clientReferenceId,
    metadata: { ...hint.metadata },
    url: fakeCheckoutUrl(sessionId, hint.successUrl),
    accountId: hint.accountId,
    priceId: hint.priceId ?? "",
    customerEmail: hint.customerEmail,
    successUrl: hint.successUrl.replace("{CHECKOUT_SESSION_ID}", sessionId),
    cancelUrl: hint.cancelUrl,
    applicationFeePercent: hint.applicationFeePercent,
  };
  fakeState.sessions.set(sessionId, s);
  return s;
}

const resultSession = (s: FakeSession) => ({ ...sessionInfo(s), successUrl: s.successUrl, cancelUrl: s.cancelUrl });

/** Fee percent (up to 2 decimals) back to basis points without float drift. */
const percentToBps = (percent: number) => Math.round(percent * 100);

function paymentDetails(args: {
  paymentIntentId: string;
  chargeId: string;
  invoiceId: string;
  customerId: string | null;
  amountCents: number;
  currency: string;
  feePercent: number;
  card: { brand: string; last4: string };
  succeeded: boolean;
  at: Date;
}): PaymentDetails {
  const fee = args.succeeded ? applicationFeeCents(args.amountCents, percentToBps(args.feePercent)) : null;
  const stripeFee = args.succeeded ? estimatedStripeFeeCents(args.amountCents) : null;
  return {
    paymentIntentId: args.paymentIntentId,
    status: args.succeeded ? "succeeded" : "failed",
    currency: args.currency,
    amountCents: args.amountCents,
    amountCapturedCents: args.succeeded ? args.amountCents : 0,
    amountRefundedCents: 0,
    applicationFeeCents: fee,
    applicationFeeRefundedCents: 0,
    stripeFeeCents: stripeFee,
    netCents: args.succeeded ? args.amountCents - (stripeFee ?? 0) - (fee ?? 0) : null,
    settlementCurrency: args.succeeded ? args.currency : null,
    chargeId: args.chargeId,
    invoiceId: args.invoiceId,
    customerId: args.customerId,
    cardBrand: args.card.brand,
    cardLast4: args.card.last4,
    receiptUrl: null,
    failureCode: args.succeeded ? null : "card_declined",
    failureMessage: args.succeeded ? null : "Your card was declined.",
    disputeStatus: null,
    description: null,
    // Invoice PaymentIntents carry no subscription metadata at Stripe either.
    metadata: {},
    createdAt: args.at,
    livemode: false,
  };
}

/** Record the invoice's PaymentIntent so the fake ledger methods (details, refunds) know it. */
function rememberIntent(p: PaymentDetails): void {
  fakeState.intents.set(p.paymentIntentId, {
    id: p.paymentIntentId,
    amountCents: p.amountCents,
    status: p.status === "succeeded" ? "captured" : "failed",
    cardBrand: p.cardBrand,
    cardLast4: p.cardLast4,
    captureBefore: null,
    declineMessage: p.failureMessage,
    refundedCents: 0,
    currency: p.currency,
    captureMethod: "automatic",
    applicationFeeCents: p.applicationFeeCents,
    applicationFeeRefundedCents: 0,
    chargeId: p.chargeId,
    invoiceId: p.invoiceId,
    customerId: p.customerId,
    description: p.description,
    metadata: {},
    failureCode: p.failureCode,
    createdAt: p.createdAt,
  });
}

/**
 * Pay a fake hosted checkout. On success the session completes and the
 * events Stripe would send are returned, in order: checkout.session.completed,
 * customer.subscription.created, invoice.paid, payment_intent.succeeded.
 * A decline or an authentication challenge returns no events and leaves the
 * session open. Completing an already completed session returns the first
 * result again with no events.
 */
export function fakeCompleteCheckout(
  sessionId: string,
  input: { cardNumber: string; authenticated?: boolean; hint?: FakeCheckoutHint },
): FakeCheckoutResult {
  const done = extras.completions.get(sessionId);
  if (done && fakeState.sessions.get(sessionId)?.status === "complete") return { ...done, events: [] };

  let session = fakeState.sessions.get(sessionId);
  if (!session) {
    if (!input.hint) throw new Error(`No such checkout session: '${sessionId}'`);
    session = sessionFromHint(sessionId, input.hint);
  }
  if (session.status === "expired") {
    return { ok: false, events: [], session: resultSession(session), declineMessage: "This checkout expired." };
  }

  const digits = String(input.cardNumber ?? "").replace(/\D/g, "");
  if (digits.length < 12) {
    return { ok: false, events: [], session: resultSession(session), declineMessage: "Your card number is incomplete." };
  }
  if (digits === FAKE_CARDS.declined) {
    return { ok: false, events: [], session: resultSession(session), declineMessage: "Your card was declined." };
  }
  if (digits === FAKE_CARDS.authenticationRequired && !input.authenticated) {
    return {
      ok: false,
      events: [],
      session: resultSession(session),
      needsAction: true,
      declineMessage: "Your bank needs you to confirm this payment.",
    };
  }

  const price = session.priceId ? fakeState.prices.get(session.priceId) : undefined;
  const amountCents = input.hint?.priceCents ?? price?.unitAmountCents;
  const currency = input.hint?.currency ?? price?.currency;
  const interval = input.hint?.interval ?? price?.interval;
  const intervalCount = input.hint?.intervalCount ?? price?.intervalCount ?? 1;
  if (amountCents === undefined || !currency || !interval) {
    throw new Error(`fakeCompleteCheckout: unknown price for session '${sessionId}' (pass a hint)`);
  }

  const now = new Date();
  const accountId = session.accountId;
  const card = { brand: cardBrand(digits), last4: digits.slice(-4) };
  const customerId = fakeId("cus");
  const subscriptionId = fakeId("sub");
  const invoiceId = fakeId("in");
  const paymentIntentId = fakeId("pi");
  const chargeId = fakeId("ch");
  const periodEnd = addBillingInterval(now, interval, intervalCount);

  session.status = "complete";
  session.paymentStatus = "paid";
  session.customerId = customerId;
  session.subscriptionId = subscriptionId;

  const subscription: StoredSubscription = {
    subscriptionId,
    accountId,
    customerId,
    status: "active",
    priceId: session.priceId || null,
    currentPeriodStart: now,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    endedAt: null,
    latestInvoiceId: invoiceId,
    metadata: { ...session.metadata },
  };
  fakeState.subscriptions.set(subscriptionId, subscription);
  extras.cards.set(subscriptionId, card);
  if (digits === FAKE_CARDS.renewalsFail) extras.failingRenewals.add(subscriptionId);

  const invoice: InvoiceInfo = {
    invoiceId,
    subscriptionId,
    customerId,
    status: "paid",
    amountDueCents: amountCents,
    amountPaidCents: amountCents,
    currency,
    paymentIntentId,
    hostedInvoiceUrl: null,
    attemptCount: 1,
    nextPaymentAttempt: null,
    billingReason: "subscription_create",
    lastPaymentError: null,
    periodStart: now,
    periodEnd,
    createdAt: now,
  };
  fakeState.invoices.set(invoiceId, { ...invoice, accountId });

  const payment = paymentDetails({
    paymentIntentId,
    chargeId,
    invoiceId,
    customerId,
    amountCents,
    currency,
    feePercent: session.applicationFeePercent,
    card,
    succeeded: true,
    at: now,
  });
  rememberIntent(payment);

  const events: PaymentEvent[] = [
    { ...baseEvent("checkout.session.completed", accountId, now), kind: "checkout", session: sessionInfo(session) },
    { ...baseEvent("customer.subscription.created", accountId, now), kind: "subscription", subscription: subscriptionInfo(subscription) },
    { ...baseEvent("invoice.paid", accountId, now), kind: "invoice", invoice: { ...invoice } },
    { ...baseEvent("payment_intent.succeeded", accountId, now), kind: "payment", payment },
  ];
  const result: FakeCheckoutResult = { ok: true, events, session: resultSession(session) };
  extras.completions.set(sessionId, result);
  return result;
}

/** Simulate Stripe expiring an open checkout (checkout.session.expired). */
export function fakeExpireCheckout(sessionId: string): PaymentEvent[] {
  const session = fakeState.sessions.get(sessionId);
  if (!session || session.status !== "open") return [];
  session.status = "expired";
  return [{ ...baseEvent("checkout.session.expired", session.accountId, new Date()), kind: "checkout", session: sessionInfo(session) }];
}

export interface FakeRenewArgs {
  accountId: string | null;
  subscriptionId: string;
  customerId: string | null;
  priceCents: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  /** Tymo's fee as a percent (2 = 2%). */
  feePercent: number;
  outcome: "paid" | "failed";
  /** End of the period being renewed; the new period starts here. */
  currentPeriodEnd: Date;
  /**
   * Retry the open invoice of a past-due subscription instead of starting a
   * new period: the period stays put and the failed invoice's ids are reused
   * when known (Stripe retries the same invoice and PaymentIntent).
   */
  retry?: { invoiceId: string | null; paymentIntentId: string | null; currentPeriodStart: Date | null };
}

/**
 * Simulate the next renewal of a subscription. Works for subscriptions this
 * process never saw. Paid: customer.subscription.updated (period advanced),
 * invoice.paid, payment_intent.succeeded. Failed: customer.subscription.updated
 * (past_due, period advanced as at Stripe), invoice.payment_failed,
 * payment_intent.payment_failed. A subscription paid with the 0341 card
 * always fails to renew.
 */
export function fakeRenew(args: FakeRenewArgs): PaymentEvent[] {
  const now = new Date();
  const sub = knownOrSynthesized(args.subscriptionId, args.accountId);
  const outcome = extras.failingRenewals.has(args.subscriptionId) ? "failed" : args.outcome;
  const paid = outcome === "paid";
  const card = extras.cards.get(args.subscriptionId) ?? { brand: "visa", last4: "4242" };
  const retry = args.retry;
  const periodStart = retry
    ? (retry.currentPeriodStart ?? sub.currentPeriodStart ?? args.currentPeriodEnd)
    : args.currentPeriodEnd;
  const periodEnd = retry ? args.currentPeriodEnd : addBillingInterval(periodStart, args.interval, args.intervalCount);
  const invoiceId = retry?.invoiceId ?? fakeId("in");
  const paymentIntentId = retry?.paymentIntentId ?? fakeId("pi");
  const chargeId = fakeId("ch");
  const attemptCount = retry ? (fakeState.invoices.get(invoiceId)?.attemptCount ?? 1) + 1 : 1;

  sub.customerId = sub.customerId ?? args.customerId;
  sub.status = paid ? "active" : "past_due";
  sub.currentPeriodStart = periodStart;
  sub.currentPeriodEnd = periodEnd;
  sub.latestInvoiceId = invoiceId;
  sub.endedAt = null;

  const invoice: InvoiceInfo = {
    invoiceId,
    subscriptionId: args.subscriptionId,
    customerId: sub.customerId,
    status: paid ? "paid" : "open",
    amountDueCents: args.priceCents,
    amountPaidCents: paid ? args.priceCents : 0,
    currency: args.currency,
    paymentIntentId,
    hostedInvoiceUrl: null,
    attemptCount,
    nextPaymentAttempt: paid ? null : new Date(now.getTime() + 3 * 24 * 3600 * 1000),
    billingReason: "subscription_cycle",
    lastPaymentError: paid ? null : "Your card was declined.",
    periodStart,
    periodEnd,
    createdAt: now,
  };
  fakeState.invoices.set(invoiceId, { ...invoice, accountId: args.accountId });

  const payment = paymentDetails({
    paymentIntentId,
    chargeId,
    invoiceId,
    customerId: sub.customerId,
    amountCents: args.priceCents,
    currency: args.currency,
    feePercent: args.feePercent,
    card,
    succeeded: paid,
    at: now,
  });
  rememberIntent(payment);

  return [
    { ...baseEvent("customer.subscription.updated", args.accountId, now), kind: "subscription", subscription: subscriptionInfo(sub) },
    { ...baseEvent(paid ? "invoice.paid" : "invoice.payment_failed", args.accountId, now), kind: "invoice", invoice: { ...invoice } },
    {
      ...baseEvent(paid ? "payment_intent.succeeded" : "payment_intent.payment_failed", args.accountId, now),
      kind: "payment",
      payment,
    },
  ];
}
