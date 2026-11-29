import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { toPaymentEvent, eventFamily, STRIPE_WEBHOOK_EVENTS } = await import("./stripe-events");

const ACCT = "acct_test_facility";
const T0 = 1_795_000_000; // event.created (unix seconds)
const NOW = new Date("2026-11-28T15:00:00.000Z"); // re-fetch time

function makeClient() {
  return {
    paymentIntents: { retrieve: vi.fn() },
    refunds: { retrieve: vi.fn() },
    disputes: { retrieve: vi.fn(), list: vi.fn() },
    payouts: { retrieve: vi.fn() },
    accounts: { retrieve: vi.fn() },
    invoicePayments: { list: vi.fn() },
    applicationFees: { retrieve: vi.fn() },
    checkout: { sessions: { retrieve: vi.fn() } },
    subscriptions: { retrieve: vi.fn() },
    invoices: { retrieve: vi.fn() },
  };
}

let client: ReturnType<typeof makeClient>;
const getClient = () => client as unknown as Stripe;

beforeEach(() => {
  client = makeClient();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

function stripeEvent(type: string, object: Record<string, unknown>, overrides: Record<string, unknown> = {}): Stripe.Event {
  return {
    id: "evt_1",
    object: "event",
    type,
    account: ACCT,
    api_version: "2026-11-18.endive",
    created: T0,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    data: { object },
    ...overrides,
  } as unknown as Stripe.Event;
}

const missing = () => Object.assign(new Error("No such object"), { type: "StripeInvalidRequestError", code: "resource_missing" });

const intent = (overrides: Record<string, unknown> = {}) => ({
  id: "pi_1",
  object: "payment_intent",
  amount: 12000,
  amount_received: 12000,
  application_fee_amount: 240,
  created: T0 - 60,
  currency: "usd",
  customer: null,
  description: "Indoor Field",
  last_payment_error: null,
  latest_charge: {
    id: "ch_1",
    amount_captured: 12000,
    amount_refunded: 0,
    application_fee: null,
    application_fee_amount: 240,
    disputed: false,
    status: "succeeded",
    balance_transaction: { currency: "usd", net: 11382, fee_details: [{ type: "stripe_fee", amount: 378 }] },
  },
  livemode: false,
  metadata: { tenant_id: "t1", booking_id: "b1" },
  status: "succeeded",
  ...overrides,
});

const subscription = (overrides: Record<string, unknown> = {}) => ({
  id: "sub_1",
  customer: "cus_1",
  status: "active",
  cancel_at: null,
  cancel_at_period_end: false,
  canceled_at: null,
  ended_at: null,
  latest_invoice: "in_1",
  metadata: {},
  items: { data: [{ price: { id: "price_1" }, current_period_start: T0, current_period_end: T0 + 30 * 86400 }] },
  ...overrides,
});

describe("toPaymentEvent: re-fetches the latest object on the connected account", () => {
  it("payment_intent.* -> payment (observedAt = re-fetch time)", async () => {
    client.paymentIntents.retrieve.mockResolvedValue(intent());
    const event = await toPaymentEvent(stripeEvent("payment_intent.succeeded", { id: "pi_1", status: "processing" }), getClient);
    expect(client.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1", { expand: ["latest_charge.balance_transaction"] }, { stripeAccount: ACCT });
    expect(event).toMatchObject({
      eventId: "evt_1",
      sourceType: "payment_intent.succeeded",
      accountId: ACCT,
      livemode: false,
      observedAt: NOW,
      kind: "payment",
      payment: { paymentIntentId: "pi_1", status: "succeeded", stripeFeeCents: 378, netCents: 11382 },
    });
  });

  it("charge.* -> payment through the charge's PaymentIntent", async () => {
    client.paymentIntents.retrieve.mockResolvedValue(intent());
    const event = await toPaymentEvent(stripeEvent("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_1" }), getClient);
    expect(client.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1", expect.anything(), { stripeAccount: ACCT });
    expect(event).toMatchObject({ kind: "payment", payment: { paymentIntentId: "pi_1" }, observedAt: NOW });
  });

  it("ignores a charge without a PaymentIntent", async () => {
    const event = await toPaymentEvent(stripeEvent("charge.succeeded", { id: "ch_legacy", payment_intent: null }), getClient);
    expect(event.kind).toBe("ignored");
    expect(client.paymentIntents.retrieve).not.toHaveBeenCalled();
  });

  it.each(["charge.refund.updated", "refund.created", "refund.updated", "refund.failed"])("%s -> refund", async (type) => {
    client.refunds.retrieve.mockResolvedValue({ id: "re_1", amount: 6000, currency: "usd", status: "succeeded", payment_intent: "pi_1", charge: "ch_1", metadata: {}, created: T0 });
    const event = await toPaymentEvent(stripeEvent(type, { id: "re_1", object: "refund" }), getClient);
    expect(client.refunds.retrieve).toHaveBeenCalledWith("re_1", {}, { stripeAccount: ACCT });
    expect(event).toMatchObject({ kind: "refund", refund: { refundId: "re_1", status: "succeeded", amountCents: 6000 }, observedAt: NOW });
  });

  it("charge.dispute.* -> dispute", async () => {
    client.disputes.retrieve.mockResolvedValue({ id: "dp_1", charge: "ch_1", payment_intent: "pi_1", amount: 12000, currency: "usd", reason: "fraudulent", status: "needs_response", evidence_details: { due_by: T0 + 86400 }, created: T0 });
    const event = await toPaymentEvent(stripeEvent("charge.dispute.created", { id: "dp_1", object: "dispute" }), getClient);
    expect(client.disputes.retrieve).toHaveBeenCalledWith("dp_1", {}, { stripeAccount: ACCT });
    expect(event).toMatchObject({ kind: "dispute", dispute: { disputeId: "dp_1", status: "needs_response" } });
  });

  it("payout.* -> payout", async () => {
    client.payouts.retrieve.mockResolvedValue({ id: "po_1", amount: 5000, currency: "usd", status: "paid", arrival_date: T0, method: "standard", automatic: true, failure_code: null, failure_message: null, created: T0 });
    const event = await toPaymentEvent(stripeEvent("payout.paid", { id: "po_1", object: "payout" }), getClient);
    expect(client.payouts.retrieve).toHaveBeenCalledWith("po_1", {}, { stripeAccount: ACCT });
    expect(event).toMatchObject({ kind: "payout", payout: { payoutId: "po_1", status: "paid" } });
  });

  it("checkout.session.* -> checkout", async () => {
    client.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_1", status: "complete", payment_status: "paid", mode: "subscription", subscription: "sub_1", customer: "cus_1", client_reference_id: "mem_1", metadata: {}, url: null });
    const event = await toPaymentEvent(stripeEvent("checkout.session.completed", { id: "cs_1", object: "checkout.session" }), getClient);
    expect(client.checkout.sessions.retrieve).toHaveBeenCalledWith("cs_1", {}, { stripeAccount: ACCT });
    expect(event).toMatchObject({ kind: "checkout", session: { sessionId: "cs_1", subscriptionId: "sub_1", status: "complete" } });
  });

  it("customer.subscription.* -> subscription", async () => {
    client.subscriptions.retrieve.mockResolvedValue(subscription({ status: "canceled", ended_at: T0 }));
    const event = await toPaymentEvent(stripeEvent("customer.subscription.deleted", { id: "sub_1", object: "subscription" }), getClient);
    expect(client.subscriptions.retrieve).toHaveBeenCalledWith("sub_1", {}, { stripeAccount: ACCT });
    expect(event).toMatchObject({ kind: "subscription", subscription: { subscriptionId: "sub_1", status: "canceled" } });
  });

  it.each(["invoice.paid", "invoice.payment_failed", "invoice.payment_action_required", "invoice.finalized", "invoice.updated", "invoice.voided", "invoice.marked_uncollectible"])(
    "%s -> invoice (payments expanded)",
    async (type) => {
      client.invoices.retrieve.mockResolvedValue({
        id: "in_1",
        status: "paid",
        attempt_count: 1,
        amount_due: 4500,
        amount_paid: 4500,
        currency: "usd",
        created: T0,
        parent: { subscription_details: { subscription: "sub_1" } },
        payments: { data: [{ is_default: true, payment: { type: "payment_intent", payment_intent: "pi_inv" } }] },
      });
      const event = await toPaymentEvent(stripeEvent(type, { id: "in_1", object: "invoice" }), getClient);
      expect(client.invoices.retrieve).toHaveBeenCalledWith("in_1", { expand: ["payments"] }, { stripeAccount: ACCT });
      expect(event).toMatchObject({ kind: "invoice", invoice: { invoiceId: "in_1", subscriptionId: "sub_1", paymentIntentId: "pi_inv" } });
    },
  );

  it("account.updated -> account status (platform read, no Stripe-Account header)", async () => {
    client.accounts.retrieve.mockResolvedValue({ id: ACCT, charges_enabled: true, details_submitted: true, payouts_enabled: true, country: "us", default_currency: "usd", requirements: { currently_due: [], past_due: [], disabled_reason: null } });
    const event = await toPaymentEvent(stripeEvent("account.updated", { id: ACCT, object: "account", charges_enabled: false }), getClient);
    expect(client.accounts.retrieve).toHaveBeenCalledWith(ACCT);
    expect(event).toEqual({
      eventId: "evt_1",
      sourceType: "account.updated",
      accountId: ACCT,
      observedAt: NOW,
      livemode: false,
      kind: "account",
      account: {
        accountId: ACCT,
        chargesEnabled: true,
        detailsSubmitted: true,
        payoutsEnabled: true,
        requirementsDue: [],
        disabledReason: null,
        country: "US",
        defaultCurrency: "usd",
      },
    });
  });

  it("takes the account from the object on account.updated without event.account", async () => {
    client.accounts.retrieve.mockResolvedValue({ id: ACCT, charges_enabled: true, details_submitted: true, payouts_enabled: false });
    const event = await toPaymentEvent(stripeEvent("account.updated", { id: ACCT, object: "account" }, { account: undefined }), getClient);
    expect(event.accountId).toBe(ACCT);
    expect(event.kind).toBe("account");
  });
});

describe("toPaymentEvent: resource_missing falls back to the embedded object", () => {
  it("maps the embedded PaymentIntent, stamped with the event's creation time", async () => {
    client.paymentIntents.retrieve.mockRejectedValue(missing());
    const embedded = intent({ status: "canceled", latest_charge: "ch_1" });
    const event = await toPaymentEvent(stripeEvent("payment_intent.canceled", embedded), getClient);
    expect(event).toMatchObject({ kind: "payment", observedAt: new Date(T0 * 1000), payment: { paymentIntentId: "pi_1", status: "canceled", chargeId: "ch_1", netCents: null } });
  });

  it("maps an embedded charge when its PaymentIntent is gone", async () => {
    client.paymentIntents.retrieve.mockRejectedValue(missing());
    const event = await toPaymentEvent(
      stripeEvent("charge.captured", { id: "ch_1", object: "charge", payment_intent: "pi_1", status: "succeeded", captured: true, amount: 12000, amount_captured: 12000, amount_refunded: 0, currency: "usd", created: T0, livemode: false, metadata: {} }),
      getClient,
    );
    expect(event).toMatchObject({ kind: "payment", observedAt: new Date(T0 * 1000), payment: { paymentIntentId: "pi_1", chargeId: "ch_1", status: "succeeded" } });
  });

  it("maps embedded subscriptions and invoices", async () => {
    client.subscriptions.retrieve.mockRejectedValue(missing());
    const sub = await toPaymentEvent(stripeEvent("customer.subscription.updated", subscription({ status: "past_due" })), getClient);
    expect(sub).toMatchObject({ kind: "subscription", observedAt: new Date(T0 * 1000), subscription: { status: "past_due" } });

    client.invoices.retrieve.mockRejectedValue(missing());
    const inv = await toPaymentEvent(stripeEvent("invoice.voided", { id: "in_1", status: "void", created: T0, currency: "usd", amount_due: 0, amount_paid: 0 }), getClient);
    expect(inv).toMatchObject({ kind: "invoice", observedAt: new Date(T0 * 1000), invoice: { invoiceId: "in_1", status: "void", paymentIntentId: null } });
  });

  it("rethrows network and server errors so Stripe redelivers", async () => {
    client.paymentIntents.retrieve.mockRejectedValue(Object.assign(new Error("socket hang up"), { type: "StripeConnectionError" }));
    await expect(toPaymentEvent(stripeEvent("payment_intent.succeeded", { id: "pi_1" }), getClient)).rejects.toThrow("socket hang up");
    client.refunds.retrieve.mockRejectedValue(Object.assign(new Error("Stripe is down"), { type: "StripeAPIError", statusCode: 500 }));
    await expect(toPaymentEvent(stripeEvent("refund.updated", { id: "re_1" }), getClient)).rejects.toThrow("Stripe is down");
  });
});

describe("toPaymentEvent: everything else is ignored", () => {
  it.each(["customer.created", "invoice.created", "invoice.upcoming", "price.updated", "balance.available", "application_fee.created"])(
    "%s -> ignored without calling Stripe",
    async (type) => {
      const event = await toPaymentEvent(stripeEvent(type, { id: "obj_1" }, { id: "evt_9", livemode: true }), getClient);
      expect(event).toEqual({ eventId: "evt_9", sourceType: type, accountId: ACCT, observedAt: new Date(T0 * 1000), livemode: true, kind: "ignored" });
      for (const resource of Object.values(client)) {
        for (const fn of Object.values(resource)) {
          if (typeof fn === "function") expect(fn).not.toHaveBeenCalled();
        }
      }
      expect(client.checkout.sessions.retrieve).not.toHaveBeenCalled();
    },
  );

  it("ignores payment events on the platform account (no facility)", async () => {
    const event = await toPaymentEvent(stripeEvent("payment_intent.succeeded", { id: "pi_platform" }, { account: undefined }), getClient);
    expect(event).toMatchObject({ kind: "ignored", accountId: null });
    expect(client.paymentIntents.retrieve).not.toHaveBeenCalled();
  });
});

describe("STRIPE_WEBHOOK_EVENTS", () => {
  it("only subscribes to events the adapter maps, each once", () => {
    expect(new Set(STRIPE_WEBHOOK_EVENTS).size).toBe(STRIPE_WEBHOOK_EVENTS.length);
    for (const type of STRIPE_WEBHOOK_EVENTS) expect(eventFamily(type), type).not.toBeNull();
    for (const required of ["account.updated", "payment_intent.amount_capturable_updated", "charge.refunded", "charge.dispute.created", "payout.paid", "checkout.session.completed", "customer.subscription.updated", "invoice.paid", "invoice.payment_failed"]) {
      expect(STRIPE_WEBHOOK_EVENTS).toContain(required);
    }
  });
});
