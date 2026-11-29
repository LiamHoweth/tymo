import { fakeBillingMethods } from "./fake-billing";
import { clearFakeState, fakeId, fakeOnce, fakeState, type FakeIntent } from "./fake-state";
import { applicationFeeRefundCents } from "./fees";
import type { CaptureResult, HoldInfo, LedgerStatus, PaymentDetails, PaymentProvider, RefundResult } from "./types";

/**
 * In-process fake for local dev, tests and the public demo. State lives in
 * ./fake-state.ts (globalThis) so it survives Next.js hot reloads. Unknown
 * payment ids (e.g. after a server restart, or created by another app
 * process) are treated as authorized Visa 4242 holds so dev data keeps
 * working, and refunding an unknown id with an explicit amount succeeds;
 * tests should not rely on that.
 */
const store = fakeState.intents;
const newId = fakeId;
const once = fakeOnce;

/** Connected account per intent (FakeIntent has no account field). */
const g = globalThis as Record<string, unknown>;
const intentAccounts: Map<string, string | null> = ((g.__tymoFakeIntentAccounts as Map<string, string | null>) ??= new Map());

function get(id: string): FakeIntent {
  let intent = store.get(id);
  if (!intent) {
    intent = {
      id,
      amountCents: 0,
      status: "authorized",
      cardBrand: "visa",
      cardLast4: "4242",
      captureBefore: null,
      declineMessage: null,
      refundedCents: 0,
    };
    store.set(id, intent);
  }
  return intent;
}

const info = (i: FakeIntent): HoldInfo => ({
  status: i.status,
  amountCents: i.amountCents,
  cardBrand: i.cardBrand,
  cardLast4: i.cardLast4,
  captureBefore: i.captureBefore,
  declineMessage: i.declineMessage,
});

function ledgerStatus(i: FakeIntent): LedgerStatus {
  switch (i.status) {
    case "requires_payment_method":
      return i.declineMessage ? "failed" : "pending";
    case "requires_action":
      return "requires_action";
    case "authorized":
      return "authorized";
    case "captured":
      return "succeeded";
    case "canceled":
      return "canceled";
    default:
      return "failed";
  }
}

function details(i: FakeIntent): PaymentDetails {
  return {
    paymentIntentId: i.id,
    status: ledgerStatus(i),
    currency: i.currency ?? "usd",
    amountCents: i.amountCents,
    amountCapturedCents: i.status === "captured" ? i.amountCents : 0,
    amountRefundedCents: i.refundedCents,
    applicationFeeCents: i.applicationFeeCents ?? null,
    applicationFeeRefundedCents: i.applicationFeeRefundedCents ?? 0,
    stripeFeeCents: null,
    netCents: null,
    settlementCurrency: null,
    chargeId: i.chargeId ?? null,
    invoiceId: i.invoiceId ?? null,
    customerId: i.customerId ?? null,
    cardBrand: i.cardBrand,
    cardLast4: i.cardLast4,
    receiptUrl: null,
    failureCode: i.failureCode ?? null,
    failureMessage: i.declineMessage,
    disputeStatus: i.disputeStatus ?? null,
    description: i.description ?? null,
    metadata: { ...(i.metadata ?? {}) },
    createdAt: i.createdAt ?? new Date(0),
    livemode: false,
  };
}

export const fakePaymentProvider: PaymentProvider = {
  mode: "fake",

  async createHold(args) {
    return once(`create:${args.idempotencyKey}`, () => {
      const id = newId("pi");
      store.set(id, {
        id,
        amountCents: args.amountCents,
        status: "requires_payment_method",
        cardBrand: null,
        cardLast4: null,
        captureBefore: null,
        declineMessage: null,
        refundedCents: 0,
        currency: args.currency.toLowerCase(),
        captureMethod: "manual",
        applicationFeeCents: args.applicationFeeCents,
        applicationFeeRefundedCents: 0,
        chargeId: null,
        description: args.description,
        metadata: { ...args.metadata },
        createdAt: new Date(),
      });
      intentAccounts.set(id, args.stripeAccountId);
      return { paymentIntentId: id, clientSecret: null };
    });
  },

  async getHold({ paymentIntentId }) {
    return info(get(paymentIntentId));
  },

  async simulateConfirm({ paymentIntentId, cardNumber }) {
    const intent = get(paymentIntentId);
    const digits = cardNumber.replace(/\D/g, "");
    if (digits.length < 12) {
      intent.status = "requires_payment_method";
      intent.declineMessage = "Your card number is incomplete.";
      intent.failureCode = "incomplete_number";
    } else if (digits === "4000000000000002") {
      intent.status = "requires_payment_method";
      intent.declineMessage = "Your card was declined.";
      intent.failureCode = "card_declined";
    } else {
      intent.status = "authorized";
      intent.declineMessage = null;
      intent.failureCode = null;
      intent.cardBrand = digits.startsWith("4") ? "visa" : digits.startsWith("5") ? "mastercard" : "card";
      intent.cardLast4 = digits.slice(-4);
      intent.captureBefore = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
      intent.chargeId ??= newId("ch");
    }
    return info(intent);
  },

  async capture({ paymentIntentId, idempotencyKey }): Promise<CaptureResult> {
    return once(`capture:${idempotencyKey}`, () => {
      const intent = get(paymentIntentId);
      if (intent.status === "captured") return { ok: true as const, amountCapturedCents: intent.amountCents };
      if (intent.status !== "authorized") return { ok: false as const, reason: `cannot capture a ${intent.status} payment` };
      intent.status = "captured";
      intent.chargeId ??= newId("ch");
      return { ok: true as const, amountCapturedCents: intent.amountCents };
    });
  },

  async cancel({ paymentIntentId }) {
    const intent = get(paymentIntentId);
    if (intent.status !== "captured") intent.status = "canceled";
  },

  async refund({ paymentIntentId, amountCents, refundApplicationFee, idempotencyKey, metadata }): Promise<RefundResult> {
    return once(`refund:${idempotencyKey}`, () => {
      let intent = store.get(paymentIntentId);
      if (!intent) {
        // Created by another process (e.g. a membership invoice paid on the
        // company website): trust the caller's amount, like Stripe would.
        intent = {
          id: paymentIntentId,
          amountCents,
          status: "captured",
          cardBrand: "visa",
          cardLast4: "4242",
          captureBefore: null,
          declineMessage: null,
          refundedCents: 0,
          currency: "usd",
          chargeId: newId("ch"),
          createdAt: new Date(),
        };
        store.set(paymentIntentId, intent);
      }
      if (intent.status !== "captured") return { ok: false as const, reason: "payment was not captured" };
      if (!Number.isInteger(amountCents) || amountCents <= 0) return { ok: false as const, reason: "amount must be a positive integer" };
      const remaining = intent.amountCents - intent.refundedCents;
      const amount = Math.min(amountCents, remaining > 0 ? remaining : amountCents);
      intent.refundedCents += amount;
      const fee = intent.applicationFeeCents ?? 0;
      if (refundApplicationFee && fee > 0 && intent.amountCents > 0) {
        const share = intent.refundedCents >= intent.amountCents ? fee : (intent.applicationFeeRefundedCents ?? 0) + applicationFeeRefundCents(amount, intent.amountCents, fee);
        intent.applicationFeeRefundedCents = Math.min(fee, share);
      }
      const refundId = newId("re");
      fakeState.refunds.set(refundId, {
        id: refundId,
        paymentIntentId,
        amountCents: amount,
        currency: intent.currency ?? "usd",
        status: "succeeded",
        metadata: { ...(metadata ?? {}) },
        createdAt: new Date(),
      });
      return { ok: true as const, refundId, amountRefundedCents: amount };
    });
  },

  async createConnectedAccount() {
    return { stripeAccountId: newId("acct") };
  },

  async createOnboardingLink({ returnUrl }) {
    // Fake onboarding completes immediately.
    return { url: `${returnUrl}${returnUrl.includes("?") ? "&" : "?"}fake_onboarding=done` };
  },

  async getAccountStatus() {
    return { chargesEnabled: true, detailsSubmitted: true, payoutsEnabled: true, requirementsDue: [], disabledReason: null };
  },

  async registerWalletDomain() {
    // Nothing to register without Stripe; wallets are simulated as ready.
    return { ok: true };
  },

  // ---- ledger snapshots (reconciliation and demos)

  async getPaymentDetails({ paymentIntentId }) {
    return details(get(paymentIntentId));
  },

  async listPayments({ stripeAccountId, createdAfter, limit }) {
    return [...store.values()]
      .filter((i) => i.createdAt && i.createdAt.getTime() >= createdAfter.getTime())
      .filter((i) => !intentAccounts.has(i.id) || intentAccounts.get(i.id) === stripeAccountId)
      .sort((a, b) => b.createdAt!.getTime() - a.createdAt!.getTime())
      .slice(0, Math.max(0, limit))
      .map(details);
  },

  async listPayouts({ stripeAccountId, limit }) {
    return [...fakeState.payouts.values()]
      .filter((p) => p.accountId === stripeAccountId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, Math.max(0, limit))
      .map(({ accountId: _accountId, ...p }) => {
        void _accountId;
        return p;
      });
  },

  // Memberships (Stripe Billing equivalents), see ./fake-billing.ts.
  ...fakeBillingMethods,
};

/** Test helper: make an authorized hold unusable, like a lapsed or voided authorization. */
export function fakeVoidHold(paymentIntentId: string) {
  get(paymentIntentId).status = "canceled";
}

/** Test helper: wipe fake state between tests. */
export function resetFakePayments() {
  clearFakeState();
  intentAccounts.clear();
}
