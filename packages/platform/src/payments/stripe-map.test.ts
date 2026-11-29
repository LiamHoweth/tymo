import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import {
  accountStatusFromV1,
  checkoutInfoFromStripe,
  disputeInfoFromStripe,
  idOf,
  invoiceInfoFromStripe,
  invoicePaymentIntentId,
  ledgerStatusFromIntent,
  paymentDetailsFromCharge,
  paymentDetailsFromIntent,
  payoutInfoFromStripe,
  refundInfoFromStripe,
  subscriptionInfoFromStripe,
} from "./stripe-map";

const T0 = 1_795_000_000; // unix seconds
const at = (s: number) => new Date(s * 1000);

const as = <T>(value: unknown) => value as T;

function balanceTransaction(overrides: Record<string, unknown> = {}) {
  return {
    id: "txn_1",
    object: "balance_transaction",
    amount: 12000,
    currency: "usd",
    fee: 618,
    net: 11382,
    fee_details: [
      { amount: 378, currency: "usd", type: "stripe_fee", application: null, description: "Stripe processing fees" },
      { amount: 240, currency: "usd", type: "application_fee", application: "ca_tymo", description: "Tymo" },
    ],
    ...overrides,
  };
}

function charge(overrides: Record<string, unknown> = {}) {
  return {
    id: "ch_1",
    object: "charge",
    amount: 12000,
    amount_captured: 12000,
    amount_refunded: 0,
    application_fee: "fee_1",
    application_fee_amount: 240,
    balance_transaction: balanceTransaction(),
    captured: true,
    created: T0,
    currency: "usd",
    customer: null,
    description: "Indoor Field · Sat Dec 5",
    disputed: false,
    failure_code: null,
    failure_message: null,
    livemode: false,
    metadata: { tenant_id: "t1", booking_id: "b1" },
    payment_intent: "pi_1",
    payment_method_details: { type: "card", card: { brand: "visa", last4: "4242", capture_before: T0 + 7 * 86400 } },
    receipt_url: "https://pay.stripe.test/receipts/ch_1",
    refunded: false,
    status: "succeeded",
    ...overrides,
  };
}

function intent(overrides: Record<string, unknown> = {}) {
  return {
    id: "pi_1",
    object: "payment_intent",
    amount: 12000,
    amount_received: 12000,
    application_fee_amount: 240,
    created: T0,
    currency: "usd",
    customer: "cus_1",
    description: "Indoor Field · Sat Dec 5",
    last_payment_error: null,
    latest_charge: charge(),
    livemode: false,
    metadata: { tenant_id: "t1", booking_id: "b1" },
    status: "succeeded",
    ...overrides,
  };
}

describe("ledgerStatusFromIntent", () => {
  it.each([
    ["requires_payment_method", null, "pending"],
    ["requires_payment_method", { message: "Your card was declined." }, "failed"],
    ["requires_confirmation", null, "pending"],
    ["processing", null, "pending"],
    ["requires_action", null, "requires_action"],
    ["requires_capture", null, "authorized"],
    ["succeeded", null, "succeeded"],
    ["canceled", null, "canceled"],
    ["something_new", null, "pending"],
  ])("%s (error: %j) -> %s", (status, last_payment_error, expected) => {
    expect(ledgerStatusFromIntent(as({ status, last_payment_error }))).toBe(expected);
  });
});

describe("paymentDetailsFromIntent", () => {
  it("maps a captured booking payment with fees and net from the balance transaction", () => {
    const details = paymentDetailsFromIntent(as<Stripe.PaymentIntent>(intent()), { applicationFeeRefundedCents: 0 });
    expect(details).toEqual({
      paymentIntentId: "pi_1",
      status: "succeeded",
      currency: "usd",
      amountCents: 12000,
      amountCapturedCents: 12000,
      amountRefundedCents: 0,
      applicationFeeCents: 240,
      applicationFeeRefundedCents: 0,
      stripeFeeCents: 378,
      netCents: 11382,
      settlementCurrency: "usd",
      chargeId: "ch_1",
      invoiceId: null,
      customerId: "cus_1",
      cardBrand: "visa",
      cardLast4: "4242",
      receiptUrl: "https://pay.stripe.test/receipts/ch_1",
      failureCode: null,
      failureMessage: null,
      disputeStatus: null,
      description: "Indoor Field · Sat Dec 5",
      metadata: { tenant_id: "t1", booking_id: "b1" },
      createdAt: at(T0),
      livemode: false,
    });
  });

  it("uses the settlement currency and net of the balance transaction (cross-currency)", () => {
    const details = paymentDetailsFromIntent(
      as(intent({ latest_charge: charge({ balance_transaction: balanceTransaction({ currency: "cad", net: 15300, fee_details: [] }) }) })),
    );
    expect(details.settlementCurrency).toBe("cad");
    expect(details.netCents).toBe(15300);
    expect(details.stripeFeeCents).toBe(0);
  });

  it("leaves fees null when the charge or balance transaction isn't expanded", () => {
    const unexpandedCharge = paymentDetailsFromIntent(as(intent({ latest_charge: "ch_9", status: "requires_capture", amount_received: 0 })));
    expect(unexpandedCharge).toMatchObject({ chargeId: "ch_9", status: "authorized", stripeFeeCents: null, netCents: null, amountCapturedCents: 0 });
    const pendingBt = paymentDetailsFromIntent(as(intent({ latest_charge: charge({ balance_transaction: "txn_1" }) })));
    expect(pendingBt).toMatchObject({ stripeFeeCents: null, netCents: null, settlementCurrency: null, cardLast4: "4242" });
  });

  it("reports a decline with the issuer's code and message", () => {
    const details = paymentDetailsFromIntent(
      as(
        intent({
          status: "requires_payment_method",
          amount_received: 0,
          latest_charge: charge({ status: "failed", captured: false, amount_captured: 0, balance_transaction: null }),
          last_payment_error: { type: "card_error", code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." },
        }),
      ),
    );
    expect(details).toMatchObject({ status: "failed", failureCode: "insufficient_funds", failureMessage: "Your card has insufficient funds." });
  });

  it("carries refunds, invoice and dispute facts the adapter looked up", () => {
    const details = paymentDetailsFromIntent(as(intent({ metadata: {}, latest_charge: charge({ amount_refunded: 6000, disputed: true }) })), {
      invoiceId: "in_1",
      applicationFeeRefundedCents: 120,
      disputeStatus: "needs_response",
    });
    expect(details).toMatchObject({ amountRefundedCents: 6000, applicationFeeRefundedCents: 120, invoiceId: "in_1", disputeStatus: "needs_response" });
    // Without the lookup a disputed charge still says so in words.
    expect(paymentDetailsFromIntent(as(intent({ latest_charge: charge({ disputed: true }) }))).disputeStatus).toBe("disputed");
  });

  it("falls back to the intent's application fee and amount_received when no charge exists yet", () => {
    const details = paymentDetailsFromIntent(as(intent({ latest_charge: null, status: "requires_payment_method", amount_received: 0 })));
    expect(details).toMatchObject({ chargeId: null, applicationFeeCents: 240, amountCapturedCents: 0, cardBrand: null, status: "pending" });
  });
});

describe("paymentDetailsFromCharge", () => {
  it("maps captured, authorized, released and failed charges", () => {
    expect(paymentDetailsFromCharge(as(charge()))?.status).toBe("succeeded");
    expect(paymentDetailsFromCharge(as(charge({ captured: false, amount_captured: 0 })))?.status).toBe("authorized");
    expect(paymentDetailsFromCharge(as(charge({ captured: false, refunded: true })))?.status).toBe("canceled");
    expect(paymentDetailsFromCharge(as(charge({ status: "failed", captured: false })))?.status).toBe("failed");
    expect(paymentDetailsFromCharge(as(charge({ status: "pending" })))?.status).toBe("pending");
    expect(paymentDetailsFromCharge(as(charge()))).toMatchObject({ paymentIntentId: "pi_1", chargeId: "ch_1", stripeFeeCents: 378, netCents: 11382 });
  });

  it("returns null for a charge without a PaymentIntent", () => {
    expect(paymentDetailsFromCharge(as(charge({ payment_intent: null })))).toBeNull();
  });
});

describe("refundInfoFromStripe", () => {
  it("maps a refund", () => {
    const info = refundInfoFromStripe(
      as({
        id: "re_1",
        amount: 6000,
        currency: "usd",
        status: "succeeded",
        reason: "requested_by_customer",
        payment_intent: "pi_1",
        charge: { id: "ch_1" },
        metadata: { tenant_id: "t1" },
        created: T0,
      }),
    );
    expect(info).toEqual({
      refundId: "re_1",
      paymentIntentId: "pi_1",
      chargeId: "ch_1",
      amountCents: 6000,
      currency: "usd",
      status: "succeeded",
      reason: "requested_by_customer",
      failureReason: null,
      metadata: { tenant_id: "t1" },
      createdAt: at(T0),
    });
  });

  it("keeps failure reasons and treats unknown statuses as pending", () => {
    const failed = refundInfoFromStripe(as({ id: "re_2", amount: 1, currency: "usd", status: "failed", failure_reason: "expired_or_canceled_card", payment_intent: null, charge: null, metadata: null, reason: null, created: T0 }));
    expect(failed).toMatchObject({ status: "failed", failureReason: "expired_or_canceled_card", metadata: {} });
    expect(refundInfoFromStripe(as({ id: "re_3", amount: 1, currency: "usd", status: null, created: T0 })).status).toBe("pending");
  });
});

describe("disputeInfoFromStripe", () => {
  it("maps a dispute with its evidence deadline", () => {
    expect(
      disputeInfoFromStripe(
        as({ id: "dp_1", charge: "ch_1", payment_intent: "pi_1", amount: 12000, currency: "usd", reason: "fraudulent", status: "needs_response", evidence_details: { due_by: T0 + 86400 }, created: T0 }),
      ),
    ).toEqual({
      disputeId: "dp_1",
      chargeId: "ch_1",
      paymentIntentId: "pi_1",
      amountCents: 12000,
      currency: "usd",
      reason: "fraudulent",
      status: "needs_response",
      evidenceDueBy: at(T0 + 86400),
      createdAt: at(T0),
    });
  });
});

describe("payoutInfoFromStripe", () => {
  it("maps a payout", () => {
    expect(
      payoutInfoFromStripe(
        as({ id: "po_1", amount: 50000, currency: "usd", status: "in_transit", arrival_date: T0 + 2 * 86400, method: "standard", automatic: true, failure_code: null, failure_message: null, created: T0 }),
      ),
    ).toEqual({
      payoutId: "po_1",
      amountCents: 50000,
      currency: "usd",
      status: "in_transit",
      arrivalDate: at(T0 + 2 * 86400),
      method: "standard",
      automatic: true,
      failureCode: null,
      failureMessage: null,
      createdAt: at(T0),
    });
  });

  it("keeps failure details", () => {
    const info = payoutInfoFromStripe(as({ id: "po_2", amount: 1, currency: "usd", status: "failed", arrival_date: T0, method: "instant", automatic: false, failure_code: "account_closed", failure_message: "The bank account has been closed.", created: T0 }));
    expect(info).toMatchObject({ status: "failed", failureCode: "account_closed", automatic: false });
  });
});

describe("checkoutInfoFromStripe", () => {
  it("maps a completed subscription Checkout session", () => {
    expect(
      checkoutInfoFromStripe(
        as({
          id: "cs_1",
          status: "complete",
          payment_status: "paid",
          mode: "subscription",
          customer: "cus_1",
          subscription: { id: "sub_1" },
          payment_intent: null,
          client_reference_id: "mem_1",
          metadata: { tenant_id: "t1", membership_id: "mem_1" },
          url: null,
        }),
      ),
    ).toEqual({
      sessionId: "cs_1",
      status: "complete",
      paymentStatus: "paid",
      mode: "subscription",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      paymentIntentId: null,
      clientReferenceId: "mem_1",
      metadata: { tenant_id: "t1", membership_id: "mem_1" },
      url: null,
    });
  });

  it("defaults a null status to open", () => {
    const info = checkoutInfoFromStripe(as({ id: "cs_2", status: null, payment_status: "unpaid", mode: "subscription", metadata: null, url: "https://checkout.stripe.test/c/x" }));
    expect(info).toMatchObject({ status: "open", paymentStatus: "unpaid", metadata: {}, url: "https://checkout.stripe.test/c/x" });
  });
});

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_1",
    customer: "cus_1",
    status: "active",
    cancel_at: null,
    cancel_at_period_end: false,
    canceled_at: null,
    ended_at: null,
    latest_invoice: "in_1",
    metadata: { tenant_id: "t1", membership_id: "mem_1" },
    items: { data: [{ id: "si_1", price: { id: "price_1" }, current_period_start: T0, current_period_end: T0 + 30 * 86400 }] },
    ...overrides,
  };
}

describe("subscriptionInfoFromStripe", () => {
  it("reads the billing period from the subscription item", () => {
    expect(subscriptionInfoFromStripe(as(subscription()))).toEqual({
      subscriptionId: "sub_1",
      customerId: "cus_1",
      status: "active",
      priceId: "price_1",
      currentPeriodStart: at(T0),
      currentPeriodEnd: at(T0 + 30 * 86400),
      cancelAtPeriodEnd: false,
      canceledAt: null,
      endedAt: null,
      latestInvoiceId: "in_1",
      metadata: { tenant_id: "t1", membership_id: "mem_1" },
    });
  });

  it("treats a flexible-mode cancel_at as cancel at period end", () => {
    expect(subscriptionInfoFromStripe(as(subscription({ cancel_at_period_end: true, cancel_at: T0 + 30 * 86400 }))).cancelAtPeriodEnd).toBe(true);
    expect(subscriptionInfoFromStripe(as(subscription({ cancel_at_period_end: false, cancel_at: T0 + 30 * 86400 }))).cancelAtPeriodEnd).toBe(true);
    // Already ended: nothing pending any more.
    const ended = subscriptionInfoFromStripe(as(subscription({ status: "canceled", cancel_at: T0, ended_at: T0, canceled_at: T0 - 100 })));
    expect(ended).toMatchObject({ cancelAtPeriodEnd: false, status: "canceled", endedAt: at(T0), canceledAt: at(T0 - 100) });
  });

  it("maps past_due and unknown statuses safely", () => {
    expect(subscriptionInfoFromStripe(as(subscription({ status: "past_due" }))).status).toBe("past_due");
    expect(subscriptionInfoFromStripe(as(subscription({ status: "brand_new_status" }))).status).toBe("incomplete");
    expect(subscriptionInfoFromStripe(as(subscription({ items: { data: [] } })))).toMatchObject({ priceId: null, currentPeriodEnd: null });
  });
});

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: "in_1",
    customer: "cus_1",
    status: "paid",
    amount_due: 4500,
    amount_paid: 4500,
    currency: "usd",
    hosted_invoice_url: "https://invoice.stripe.test/i/in_1",
    attempt_count: 1,
    next_payment_attempt: null,
    billing_reason: "subscription_cycle",
    last_finalization_error: null,
    period_start: T0 - 30 * 86400,
    period_end: T0,
    created: T0,
    parent: { type: "subscription_details", subscription_details: { subscription: "sub_1", metadata: {} } },
    lines: { data: [{ id: "il_1", period: { start: T0, end: T0 + 30 * 86400 }, parent: { type: "subscription_item_details" } }] },
    payments: {
      data: [
        { id: "inpay_old", is_default: false, payment: { type: "payment_intent", payment_intent: "pi_old" } },
        { id: "inpay_1", is_default: true, payment: { type: "payment_intent", payment_intent: { id: "pi_inv" } } },
      ],
    },
    ...overrides,
  };
}

describe("invoiceInfoFromStripe", () => {
  it("links subscription (parent.subscription_details) and PaymentIntent (default invoice payment)", () => {
    expect(invoiceInfoFromStripe(as(invoice()))).toEqual({
      invoiceId: "in_1",
      subscriptionId: "sub_1",
      customerId: "cus_1",
      status: "paid",
      amountDueCents: 4500,
      amountPaidCents: 4500,
      currency: "usd",
      paymentIntentId: "pi_inv",
      hostedInvoiceUrl: "https://invoice.stripe.test/i/in_1",
      attemptCount: 1,
      nextPaymentAttempt: null,
      billingReason: "subscription_cycle",
      lastPaymentError: null,
      // The subscription line's service period, not the look-back invoice period.
      periodStart: at(T0),
      periodEnd: at(T0 + 30 * 86400),
      createdAt: at(T0),
    });
  });

  it("maps a failed renewal with the next retry and the decline reason", () => {
    const info = invoiceInfoFromStripe(as(invoice({ status: "open", amount_paid: 0, attempt_count: 2, next_payment_attempt: T0 + 3 * 86400 })), {
      lastPaymentError: "Your card was declined.",
    });
    expect(info).toMatchObject({ status: "open", attemptCount: 2, nextPaymentAttempt: at(T0 + 3 * 86400), lastPaymentError: "Your card was declined." });
  });

  it("handles invoices without payments, lines or a subscription", () => {
    const info = invoiceInfoFromStripe(as(invoice({ payments: undefined, lines: { data: [] }, parent: null, status: "void" })));
    expect(info).toMatchObject({ paymentIntentId: null, subscriptionId: null, status: "void", periodStart: at(T0 - 30 * 86400), periodEnd: at(T0) });
  });

  it("picks the newest payment_intent payment when none is default", () => {
    expect(
      invoicePaymentIntentId(
        as({ payments: { data: [{ is_default: false, payment: { type: "payment_record", payment_record: "pr_1" } }, { is_default: false, payment: { type: "payment_intent", payment_intent: "pi_2" } }] } }),
      ),
    ).toBe("pi_2");
  });
});

describe("accountStatusFromV1", () => {
  it("adds disabled reason, upper-case country and lower-case currency", () => {
    expect(
      accountStatusFromV1(
        as({
          id: "acct_1",
          charges_enabled: false,
          details_submitted: true,
          payouts_enabled: false,
          country: "us",
          default_currency: "USD",
          requirements: { currently_due: ["external_account"], past_due: ["external_account"], disabled_reason: "requirements.past_due" },
        }),
      ),
    ).toEqual({
      chargesEnabled: false,
      detailsSubmitted: true,
      payoutsEnabled: false,
      requirementsDue: ["external_account"],
      disabledReason: "requirements.past_due",
      country: "US",
      defaultCurrency: "usd",
    });
  });
});

describe("idOf", () => {
  it("reads ids from strings and expanded objects", () => {
    expect(idOf("x_1")).toBe("x_1");
    expect(idOf({ id: "x_2" })).toBe("x_2");
    expect(idOf(null)).toBeNull();
    expect(idOf(undefined)).toBeNull();
  });
});
