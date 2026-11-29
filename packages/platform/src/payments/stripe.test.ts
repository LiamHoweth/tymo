import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { createStripePaymentProvider, cleanDescriptor, mapIntentStatus } = await import("./stripe");
const { STRIPE_API_VERSION } = await import("./stripe-client");

const ACCT = "acct_test_facility";

function makeClient() {
  return {
    paymentIntents: { create: vi.fn(), retrieve: vi.fn(), capture: vi.fn(), cancel: vi.fn(), list: vi.fn() },
    refunds: { create: vi.fn(), retrieve: vi.fn() },
    accounts: { retrieve: vi.fn() },
    invoicePayments: { list: vi.fn() },
    applicationFees: { retrieve: vi.fn() },
    disputes: { list: vi.fn(), retrieve: vi.fn() },
    payouts: { list: vi.fn(), retrieve: vi.fn() },
    paymentMethodDomains: { list: vi.fn(), create: vi.fn(), update: vi.fn(), validate: vi.fn() },
    products: { create: vi.fn(), update: vi.fn() },
    prices: { create: vi.fn(), update: vi.fn() },
    checkout: { sessions: { create: vi.fn(), retrieve: vi.fn() } },
    subscriptions: { retrieve: vi.fn(), update: vi.fn(), cancel: vi.fn() },
    invoices: { retrieve: vi.fn() },
    billingPortal: { configurations: { retrieve: vi.fn(), create: vi.fn() }, sessions: { create: vi.fn() } },
    v2: { core: { accounts: { create: vi.fn() }, accountLinks: { create: vi.fn() } } },
  };
}

let client: ReturnType<typeof makeClient>;
let provider: ReturnType<typeof createStripePaymentProvider>;

beforeEach(() => {
  client = makeClient();
  provider = createStripePaymentProvider(() => client as unknown as Stripe);
});

const stripeError = (type: string, code: string, message: string) => Object.assign(new Error(message), { type, code });

describe("createHold", () => {
  it("creates a manual-capture card PaymentIntent on the connected account with Tymo's fee", async () => {
    client.paymentIntents.create.mockResolvedValue({ id: "pi_1", client_secret: "pi_1_secret_x" });
    const result = await provider.createHold({
      stripeAccountId: ACCT,
      amountCents: 12000,
      currency: "usd",
      applicationFeeCents: 240,
      description: "Indoor Field · Sat Dec 5, 5:00–6:30 PM CT",
      statementDescriptorSuffix: "REDBUD SOCCER * FIELDS 2026",
      receiptEmail: "jamie@example.com",
      metadata: { tenant_id: "t1", booking_id: "b1" },
      idempotencyKey: "hold-b1",
    });
    expect(result).toEqual({ paymentIntentId: "pi_1", clientSecret: "pi_1_secret_x" });
    expect(client.paymentIntents.create).toHaveBeenCalledTimes(1);
    const [params, options] = client.paymentIntents.create.mock.calls[0];
    expect(params).toEqual({
      amount: 12000,
      currency: "usd",
      capture_method: "manual",
      allowed_payment_method_types: ["card"],
      application_fee_amount: 240,
      description: "Indoor Field · Sat Dec 5, 5:00–6:30 PM CT",
      statement_descriptor_suffix: "REDBUD SOCCER FIELDS 2",
      receipt_email: "jamie@example.com",
      metadata: { tenant_id: "t1", booking_id: "b1" },
    });
    expect(options).toEqual({ stripeAccount: ACCT, idempotencyKey: "hold-b1" });
  });

  it("omits optional fields and refuses to charge without a connected account", async () => {
    client.paymentIntents.create.mockResolvedValue({ id: "pi_2", client_secret: "s" });
    await provider.createHold({
      stripeAccountId: ACCT,
      amountCents: 4500,
      currency: "usd",
      applicationFeeCents: 90,
      description: "N1A",
      metadata: {},
      idempotencyKey: "k",
    });
    const [params] = client.paymentIntents.create.mock.calls[0];
    expect(params).not.toHaveProperty("statement_descriptor_suffix");
    expect(params).not.toHaveProperty("receipt_email");
    await expect(
      provider.createHold({ stripeAccountId: null, amountCents: 1, currency: "usd", applicationFeeCents: 0, description: "x", metadata: {}, idempotencyKey: "k2" }),
    ).rejects.toThrow(/connected Stripe account/);
  });
});

describe("getHold", () => {
  it("expands latest_charge and maps an authorized hold", async () => {
    client.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_1",
      status: "requires_capture",
      amount: 12000,
      last_payment_error: null,
      latest_charge: {
        id: "ch_1",
        payment_method_details: { card: { brand: "visa", last4: "4242", capture_before: 1_795_500_000 } },
      },
    });
    const info = await provider.getHold({ stripeAccountId: ACCT, paymentIntentId: "pi_1" });
    expect(client.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1", { expand: ["latest_charge"] }, { stripeAccount: ACCT });
    expect(info).toEqual({
      status: "authorized",
      amountCents: 12000,
      cardBrand: "visa",
      cardLast4: "4242",
      captureBefore: new Date(1_795_500_000 * 1000).toISOString(),
      declineMessage: null,
    });
  });

  it("reports the decline message from last_payment_error", async () => {
    client.paymentIntents.retrieve.mockResolvedValue({
      id: "pi_1",
      status: "requires_payment_method",
      amount: 12000,
      last_payment_error: { message: "Your card was declined." },
      latest_charge: null,
    });
    const info = await provider.getHold({ stripeAccountId: ACCT, paymentIntentId: "pi_1" });
    expect(info.status).toBe("requires_payment_method");
    expect(info.declineMessage).toBe("Your card was declined.");
    expect(info.cardLast4).toBeNull();
  });

  it("maps every PaymentIntent status", () => {
    expect(mapIntentStatus("requires_payment_method")).toBe("requires_payment_method");
    expect(mapIntentStatus("requires_confirmation")).toBe("requires_payment_method");
    expect(mapIntentStatus("requires_action")).toBe("requires_action");
    expect(mapIntentStatus("processing")).toBe("requires_action");
    expect(mapIntentStatus("requires_capture")).toBe("authorized");
    expect(mapIntentStatus("succeeded")).toBe("captured");
    expect(mapIntentStatus("canceled")).toBe("canceled");
    expect(mapIntentStatus("something_new")).toBe("failed");
  });
});

describe("capture", () => {
  it("captures on the connected account with the idempotency key", async () => {
    client.paymentIntents.capture.mockResolvedValue({ id: "pi_1", status: "succeeded", amount_received: 12000 });
    const result = await provider.capture({ stripeAccountId: ACCT, paymentIntentId: "pi_1", idempotencyKey: "capture-b1" });
    expect(result).toEqual({ ok: true, amountCapturedCents: 12000 });
    expect(client.paymentIntents.capture).toHaveBeenCalledWith("pi_1", {}, { stripeAccount: ACCT, idempotencyKey: "capture-b1" });
  });

  it("returns ok:false when the hold lapsed (Stripe says no)", async () => {
    client.paymentIntents.capture.mockRejectedValue(
      stripeError("StripeInvalidRequestError", "payment_intent_unexpected_state", "This PaymentIntent has a status of canceled."),
    );
    client.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "canceled", amount_received: 0 });
    const result = await provider.capture({ stripeAccountId: ACCT, paymentIntentId: "pi_1", idempotencyKey: "k" });
    expect(result).toEqual({ ok: false, reason: "This PaymentIntent has a status of canceled." });
  });

  it("treats an earlier capture as success", async () => {
    client.paymentIntents.capture.mockRejectedValue(
      stripeError("StripeInvalidRequestError", "payment_intent_unexpected_state", "already succeeded"),
    );
    client.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "succeeded", amount_received: 12000 });
    expect(await provider.capture({ stripeAccountId: ACCT, paymentIntentId: "pi_1", idempotencyKey: "k" })).toEqual({
      ok: true,
      amountCapturedCents: 12000,
    });
  });

  it("rethrows network errors so the caller can retry instead of failing the booking", async () => {
    client.paymentIntents.capture.mockRejectedValue(stripeError("StripeConnectionError", "", "socket hang up"));
    await expect(provider.capture({ stripeAccountId: ACCT, paymentIntentId: "pi_1", idempotencyKey: "k" })).rejects.toThrow(
      "socket hang up",
    );
  });
});

describe("cancel", () => {
  it("cancels on the connected account", async () => {
    client.paymentIntents.cancel.mockResolvedValue({ id: "pi_1", status: "canceled" });
    await provider.cancel({ stripeAccountId: ACCT, paymentIntentId: "pi_1", idempotencyKey: "cancel-b1" });
    expect(client.paymentIntents.cancel).toHaveBeenCalledWith("pi_1", {}, { stripeAccount: ACCT, idempotencyKey: "cancel-b1" });
  });

  it("ignores an already-canceled payment", async () => {
    client.paymentIntents.cancel.mockRejectedValue(
      stripeError("StripeInvalidRequestError", "payment_intent_unexpected_state", "status of canceled"),
    );
    client.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "canceled" });
    await expect(provider.cancel({ stripeAccountId: ACCT, paymentIntentId: "pi_1", idempotencyKey: "k" })).resolves.toBeUndefined();
  });

  it("does not hide other failures", async () => {
    client.paymentIntents.cancel.mockRejectedValue(
      stripeError("StripeInvalidRequestError", "payment_intent_unexpected_state", "status of succeeded"),
    );
    client.paymentIntents.retrieve.mockResolvedValue({ id: "pi_1", status: "succeeded" });
    await expect(provider.cancel({ stripeAccountId: ACCT, paymentIntentId: "pi_1", idempotencyKey: "k" })).rejects.toThrow();
  });
});

describe("refund", () => {
  it("refunds from the facility's balance and returns Tymo's fee in proportion", async () => {
    client.refunds.create.mockResolvedValue({ id: "re_1", amount: 6000, status: "succeeded" });
    const result = await provider.refund({
      stripeAccountId: ACCT,
      paymentIntentId: "pi_1",
      amountCents: 6000,
      refundApplicationFee: true,
      idempotencyKey: "refund-b1-1",
    });
    expect(result).toEqual({ ok: true, refundId: "re_1", amountRefundedCents: 6000 });
    expect(client.refunds.create).toHaveBeenCalledWith(
      { payment_intent: "pi_1", amount: 6000, refund_application_fee: true },
      { stripeAccount: ACCT, idempotencyKey: "refund-b1-1" },
    );
  });

  it("returns ok:false when Stripe refuses", async () => {
    client.refunds.create.mockRejectedValue(stripeError("StripeInvalidRequestError", "charge_already_refunded", "Already refunded."));
    expect(
      await provider.refund({ stripeAccountId: ACCT, paymentIntentId: "pi_1", amountCents: 1, refundApplicationFee: true, idempotencyKey: "k" }),
    ).toEqual({ ok: false, reason: "Already refunded." });
  });
});

describe("Connect", () => {
  it("creates an Accounts v2 account: full Dashboard, facility pays fees, Stripe carries losses", async () => {
    client.v2.core.accounts.create.mockResolvedValue({ id: "acct_new" });
    const result = await provider.createConnectedAccount({
      tenantId: "t1",
      legalName: "Redbud Soccer Complex Inc",
      email: "owner@redbud.example",
      websiteUrl: "https://app.test/book/redbud",
      statementDescriptor: "REDBUD SOCCER",
    });
    expect(result).toEqual({ stripeAccountId: "acct_new" });
    const [params, options] = client.v2.core.accounts.create.mock.calls[0];
    expect(params.dashboard).toBe("full");
    expect(params.defaults.responsibilities).toEqual({ fees_collector: "stripe", losses_collector: "stripe" });
    expect(params.configuration.merchant.capabilities).toEqual({ card_payments: { requested: true } });
    expect(params.configuration.merchant.statement_descriptor).toEqual({ descriptor: "REDBUD SOCCER" });
    expect(params.identity).toEqual({ country: "us", business_details: { registered_name: "Redbud Soccer Complex Inc" } });
    expect(params.defaults.profile.business_url).toBe("https://app.test/book/redbud");
    expect(params.contact_email).toBe("owner@redbud.example");
    expect(params.metadata).toEqual({ tenant_id: "t1" });
    expect(options).toEqual({ idempotencyKey: "connect-account-t1" });
  });

  it("creates a v2 onboarding link", async () => {
    client.v2.core.accountLinks.create.mockResolvedValue({ url: "https://connect.stripe.test/setup/x" });
    const result = await provider.createOnboardingLink({
      stripeAccountId: "acct_new",
      refreshUrl: "https://app.test/api/stripe/connect/start",
      returnUrl: "https://app.test/api/stripe/connect/return",
    });
    expect(result).toEqual({ url: "https://connect.stripe.test/setup/x" });
    expect(client.v2.core.accountLinks.create).toHaveBeenCalledWith({
      account: "acct_new",
      use_case: {
        type: "account_onboarding",
        account_onboarding: {
          refresh_url: "https://app.test/api/stripe/connect/start",
          return_url: "https://app.test/api/stripe/connect/return",
          collection_options: { fields: "eventually_due" },
        },
      },
    });
  });

  it("maps account status", async () => {
    client.accounts.retrieve.mockResolvedValue({
      id: "acct_new",
      charges_enabled: false,
      details_submitted: true,
      payouts_enabled: false,
      requirements: { currently_due: ["external_account"], past_due: ["external_account", "tos_acceptance.date"] },
    });
    expect(await provider.getAccountStatus({ stripeAccountId: "acct_new" })).toEqual({
      chargesEnabled: false,
      detailsSubmitted: true,
      payoutsEnabled: false,
      requirementsDue: ["external_account", "tos_acceptance.date"],
      disabledReason: null,
      country: null,
      defaultCurrency: null,
    });
  });
});

describe("helpers", () => {
  it("cleans statement descriptors to Stripe's rules", () => {
    expect(cleanDescriptor('Redbud "Soccer" <Complex>')).toBe("Redbud Soccer Complex");
    expect(cleanDescriptor("A very long statement descriptor name")).toBe("A very long statement");
    expect(cleanDescriptor("ABCDEFGHIJKLMNOPQRSTUVWXYZ")).toHaveLength(22);
    expect(cleanDescriptor("12345")).toBeUndefined();
    expect(cleanDescriptor(null)).toBeUndefined();
  });

  it("pins the API version the SDK was built for", () => {
    expect(STRIPE_API_VERSION).toBe("2026-11-18.endive");
  });
});

// ------------------------------------------------------------------ fixtures

const T0 = 1_795_000_000;

function chargeFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "ch_1",
    amount: 12000,
    amount_captured: 12000,
    amount_refunded: 0,
    application_fee: "fee_1",
    application_fee_amount: 240,
    balance_transaction: {
      id: "txn_1",
      currency: "usd",
      net: 11382,
      fee_details: [
        { type: "stripe_fee", amount: 378 },
        { type: "application_fee", amount: 240 },
      ],
    },
    disputed: false,
    status: "succeeded",
    payment_method_details: { card: { brand: "visa", last4: "4242" } },
    receipt_url: null,
    ...overrides,
  };
}

function intentFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "pi_1",
    amount: 12000,
    amount_received: 12000,
    application_fee_amount: 240,
    created: T0,
    currency: "usd",
    customer: null,
    description: "Indoor Field",
    last_payment_error: null,
    latest_charge: chargeFixture(),
    livemode: false,
    metadata: { tenant_id: "t1", booking_id: "b1" },
    status: "succeeded",
    ...overrides,
  };
}

function subscriptionFixture(overrides: Record<string, unknown> = {}) {
  return {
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
  };
}

const domainRecord = (overrides: Record<string, unknown> = {}) => ({
  id: "pmd_1",
  domain_name: "book.redbud.example",
  enabled: true,
  apple_pay: { status: "active" },
  google_pay: { status: "active" },
  ...overrides,
});

// ------------------------------------------------------------- new methods

describe("createConnectedAccount country and currency", () => {
  it("uses the facility's country (lower case for Accounts v2) and currency", async () => {
    client.v2.core.accounts.create.mockResolvedValue({ id: "acct_ca" });
    await provider.createConnectedAccount({
      tenantId: "t2",
      legalName: "Redbud Soccer Complex Inc",
      email: null,
      websiteUrl: "https://app.test/book/redbud",
      statementDescriptor: null,
      country: "CA",
      currency: "CAD",
    });
    const [params] = client.v2.core.accounts.create.mock.calls[0];
    expect(params.identity.country).toBe("ca");
    expect(params.defaults.currency).toBe("cad");
    expect(params).not.toHaveProperty("contact_email");
    expect(params.configuration.merchant.statement_descriptor).toEqual({ descriptor: "Redbud Soccer Complex" });
  });
});

describe("refund metadata", () => {
  it("stores metadata on the Stripe refund", async () => {
    client.refunds.create.mockResolvedValue({ id: "re_1", amount: 100, status: "pending" });
    await provider.refund({
      stripeAccountId: ACCT,
      paymentIntentId: "pi_1",
      amountCents: 100,
      refundApplicationFee: false,
      idempotencyKey: "r1",
      metadata: { tenant_id: "t1", initiated_by: "staff_1" },
    });
    expect(client.refunds.create).toHaveBeenCalledWith(
      { payment_intent: "pi_1", amount: 100, refund_application_fee: false, metadata: { tenant_id: "t1", initiated_by: "staff_1" } },
      { stripeAccount: ACCT, idempotencyKey: "r1" },
    );
  });
});

describe("registerWalletDomain", () => {
  it("lists first, then creates the domain on the connected account", async () => {
    client.paymentMethodDomains.list.mockResolvedValue({ data: [] });
    client.paymentMethodDomains.create.mockResolvedValue(domainRecord());
    const result = await provider.registerWalletDomain({ stripeAccountId: ACCT, domain: "https://Book.Redbud.example/book/redbud" });
    expect(result).toEqual({ ok: true });
    expect(client.paymentMethodDomains.list).toHaveBeenCalledWith({ domain_name: "book.redbud.example", limit: 1 }, { stripeAccount: ACCT });
    expect(client.paymentMethodDomains.create).toHaveBeenCalledWith(
      { domain_name: "book.redbud.example", enabled: true },
      { stripeAccount: ACCT, idempotencyKey: `wallet-domain-${ACCT}-book.redbud.example` },
    );
  });

  it("is idempotent: an active registration is reused without another create", async () => {
    client.paymentMethodDomains.list.mockResolvedValue({ data: [domainRecord()] });
    expect(await provider.registerWalletDomain({ stripeAccountId: ACCT, domain: "book.redbud.example" })).toEqual({ ok: true });
    expect(client.paymentMethodDomains.create).not.toHaveBeenCalled();
    expect(client.paymentMethodDomains.validate).not.toHaveBeenCalled();
  });

  it("re-enables and re-validates an existing domain and reports what is still inactive", async () => {
    client.paymentMethodDomains.list.mockResolvedValue({ data: [domainRecord({ enabled: false, apple_pay: { status: "inactive" } })] });
    client.paymentMethodDomains.update.mockResolvedValue(domainRecord({ apple_pay: { status: "inactive" } }));
    client.paymentMethodDomains.validate.mockResolvedValue(
      domainRecord({ apple_pay: { status: "inactive", status_details: { error_message: "Verification file not found." } } }),
    );
    const result = await provider.registerWalletDomain({ stripeAccountId: ACCT, domain: "book.redbud.example" });
    expect(client.paymentMethodDomains.update).toHaveBeenCalledWith("pmd_1", { enabled: true }, { stripeAccount: ACCT });
    expect(client.paymentMethodDomains.validate).toHaveBeenCalledWith("pmd_1", {}, { stripeAccount: ACCT });
    expect(result).toEqual({ ok: false, message: "Apple Pay is not active yet: Verification file not found." });
  });

  it("refuses local or malformed domains without calling Stripe", async () => {
    for (const domain of ["localhost", "http://localhost:3000", "127.0.0.1", "redbud.test", "not a domain", ""]) {
      const result = await provider.registerWalletDomain({ stripeAccountId: ACCT, domain });
      expect(result.ok).toBe(false);
    }
    expect(client.paymentMethodDomains.list).not.toHaveBeenCalled();
  });

  it("returns Stripe's refusal and rethrows network failures", async () => {
    client.paymentMethodDomains.list.mockResolvedValue({ data: [] });
    client.paymentMethodDomains.create.mockRejectedValueOnce(stripeError("StripeInvalidRequestError", "", "Invalid domain name."));
    expect(await provider.registerWalletDomain({ stripeAccountId: ACCT, domain: "book.redbud.example" })).toEqual({
      ok: false,
      message: "Invalid domain name.",
    });
    client.paymentMethodDomains.create.mockRejectedValueOnce(stripeError("StripeConnectionError", "", "socket hang up"));
    await expect(provider.registerWalletDomain({ stripeAccountId: ACCT, domain: "book.redbud.example" })).rejects.toThrow("socket hang up");
  });
});

describe("getPaymentDetails", () => {
  it("retrieves the intent with its charge's balance transaction on the connected account", async () => {
    client.paymentIntents.retrieve.mockResolvedValue(intentFixture());
    const details = await provider.getPaymentDetails({ stripeAccountId: ACCT, paymentIntentId: "pi_1" });
    expect(client.paymentIntents.retrieve).toHaveBeenCalledWith("pi_1", { expand: ["latest_charge.balance_transaction"] }, { stripeAccount: ACCT });
    expect(details).toMatchObject({ status: "succeeded", stripeFeeCents: 378, applicationFeeCents: 240, netCents: 11382, invoiceId: null });
    // A booking payment needs no extra lookups.
    expect(client.invoicePayments.list).not.toHaveBeenCalled();
    expect(client.applicationFees.retrieve).not.toHaveBeenCalled();
    expect(client.disputes.list).not.toHaveBeenCalled();
  });

  it("finds the invoice behind a membership payment", async () => {
    client.paymentIntents.retrieve.mockResolvedValue(intentFixture({ metadata: {} }));
    client.invoicePayments.list.mockResolvedValue({ data: [{ invoice: "in_9" }] });
    const details = await provider.getPaymentDetails({ stripeAccountId: ACCT, paymentIntentId: "pi_1" });
    expect(client.invoicePayments.list).toHaveBeenCalledWith(
      { payment: { type: "payment_intent", payment_intent: "pi_1" }, limit: 1 },
      { stripeAccount: ACCT },
    );
    expect(details.invoiceId).toBe("in_9");
  });

  it("reads the refunded application fee from the platform and the dispute status", async () => {
    client.paymentIntents.retrieve.mockResolvedValue(intentFixture({ latest_charge: chargeFixture({ amount_refunded: 6000, disputed: true }) }));
    client.applicationFees.retrieve.mockResolvedValue({ id: "fee_1", amount_refunded: 120 });
    client.disputes.list.mockResolvedValue({ data: [{ id: "dp_1", status: "under_review" }] });
    const details = await provider.getPaymentDetails({ stripeAccountId: ACCT, paymentIntentId: "pi_1" });
    // Application fees live on the platform account: no Stripe-Account header.
    expect(client.applicationFees.retrieve).toHaveBeenCalledWith("fee_1");
    expect(client.disputes.list).toHaveBeenCalledWith({ payment_intent: "pi_1", limit: 1 }, { stripeAccount: ACCT });
    expect(details).toMatchObject({ amountRefundedCents: 6000, applicationFeeRefundedCents: 120, disputeStatus: "under_review" });
  });

  it("refuses without a connected account", async () => {
    await expect(provider.getPaymentDetails({ stripeAccountId: null, paymentIntentId: "pi_1" })).rejects.toThrow(/connected Stripe account/);
  });
});

describe("listPayments and listPayouts", () => {
  it("lists one page of recent payments, newest first, with fees expanded", async () => {
    client.paymentIntents.list.mockResolvedValue({ data: [intentFixture({ id: "pi_2", created: T0 + 60 }), intentFixture({ id: "pi_1" })] });
    const after = new Date(T0 * 1000 - 1500);
    const payments = await provider.listPayments({ stripeAccountId: ACCT, createdAfter: after, limit: 500 });
    expect(client.paymentIntents.list).toHaveBeenCalledWith(
      { created: { gt: T0 - 2 }, limit: 100, expand: ["data.latest_charge.balance_transaction"] },
      { stripeAccount: ACCT },
    );
    expect(payments.map((p) => p.paymentIntentId)).toEqual(["pi_2", "pi_1"]);
    // Booking payments only: no invoice lookups at all.
    expect(client.invoicePayments.list).not.toHaveBeenCalled();
  });

  it("links membership payments to their invoices with one list call per page", async () => {
    client.paymentIntents.list.mockResolvedValue({
      data: [intentFixture({ id: "pi_m2", metadata: {} }), intentFixture({ id: "pi_b" }), intentFixture({ id: "pi_m1", metadata: {} }), intentFixture({ id: "pi_own", metadata: {} })],
    });
    client.invoicePayments.list.mockResolvedValue({
      data: [
        { invoice: "in_2", payment: { type: "payment_intent", payment_intent: "pi_m2" } },
        { invoice: { id: "in_1" }, payment: { type: "payment_intent", payment_intent: "pi_m1" } },
        { invoice: "in_x", payment: { type: "payment_record", payment_record: "pr_1" } },
      ],
    });
    const payments = await provider.listPayments({ stripeAccountId: ACCT, createdAfter: new Date(T0 * 1000), limit: 50 });
    expect(client.invoicePayments.list).toHaveBeenCalledTimes(1);
    expect(client.invoicePayments.list).toHaveBeenCalledWith({ created: { gte: T0 - 3600 }, limit: 100 }, { stripeAccount: ACCT });
    expect(payments.map((p) => [p.paymentIntentId, p.invoiceId])).toEqual([
      ["pi_m2", "in_2"],
      ["pi_b", null],
      ["pi_m1", "in_1"],
      ["pi_own", null],
    ]);
  });

  it("lists payouts on the connected account", async () => {
    client.payouts.list.mockResolvedValue({
      data: [{ id: "po_1", amount: 5000, currency: "usd", status: "paid", arrival_date: T0, method: "standard", automatic: true, failure_code: null, failure_message: null, created: T0 }],
    });
    const payouts = await provider.listPayouts({ stripeAccountId: ACCT, limit: 0 });
    expect(client.payouts.list).toHaveBeenCalledWith({ limit: 1 }, { stripeAccount: ACCT });
    expect(payouts).toEqual([expect.objectContaining({ payoutId: "po_1", status: "paid", arrivalDate: new Date(T0 * 1000) })]);
  });
});

describe("ensurePlanPrice and archivePrice", () => {
  const args = {
    stripeAccountId: ACCT,
    planId: "plan_1",
    tenantId: "t1",
    productId: null,
    name: "Adult league membership",
    description: "Unlimited open play",
    unitAmountCents: 4500,
    currency: "USD",
    interval: "month" as const,
    intervalCount: 1,
    idempotencyKey: "plan-price-plan_1-v1",
  };

  it("creates the Product once (idempotent per plan) and a recurring Price on the connected account", async () => {
    client.products.create.mockResolvedValue({ id: "prod_1" });
    client.prices.create.mockResolvedValue({ id: "price_1" });
    expect(await provider.ensurePlanPrice(args)).toEqual({ productId: "prod_1", priceId: "price_1" });
    expect(client.products.create).toHaveBeenCalledWith(
      { name: "Adult league membership", description: "Unlimited open play", metadata: { tenant_id: "t1", plan_id: "plan_1" } },
      { stripeAccount: ACCT, idempotencyKey: "plan-product-plan_1" },
    );
    expect(client.prices.create).toHaveBeenCalledWith(
      {
        product: "prod_1",
        currency: "usd",
        unit_amount: 4500,
        recurring: { interval: "month", interval_count: 1 },
        metadata: { tenant_id: "t1", plan_id: "plan_1" },
      },
      { stripeAccount: ACCT, idempotencyKey: "plan-price-plan_1-v1" },
    );
  });

  it("adds a price to an existing product and keeps its name current", async () => {
    client.prices.create.mockResolvedValue({ id: "price_2" });
    const result = await provider.ensurePlanPrice({ ...args, productId: "prod_1", description: null, interval: "year", intervalCount: 1 });
    expect(result).toEqual({ productId: "prod_1", priceId: "price_2" });
    expect(client.products.create).not.toHaveBeenCalled();
    expect(client.products.update).toHaveBeenCalledWith("prod_1", { name: "Adult league membership" }, { stripeAccount: ACCT });
    expect(client.prices.create.mock.calls[0][0].recurring).toEqual({ interval: "year", interval_count: 1 });
  });

  it("archives a price, and a missing price is already archived", async () => {
    client.prices.update.mockResolvedValueOnce({ id: "price_1", active: false });
    await provider.archivePrice({ stripeAccountId: ACCT, priceId: "price_1" });
    expect(client.prices.update).toHaveBeenCalledWith("price_1", { active: false }, { stripeAccount: ACCT });
    client.prices.update.mockRejectedValueOnce(stripeError("StripeInvalidRequestError", "resource_missing", "No such price"));
    await expect(provider.archivePrice({ stripeAccountId: ACCT, priceId: "price_x" })).resolves.toBeUndefined();
    client.prices.update.mockRejectedValueOnce(stripeError("StripeAPIError", "", "boom"));
    await expect(provider.archivePrice({ stripeAccountId: ACCT, priceId: "price_x" })).rejects.toThrow("boom");
  });
});

describe("createSubscriptionCheckout", () => {
  const args = {
    stripeAccountId: ACCT,
    priceId: "price_1",
    applicationFeePercent: 2.75,
    customerEmail: "member@example.com",
    successUrl: "https://redbud.example/membership/done?session_id={CHECKOUT_SESSION_ID}",
    cancelUrl: "https://redbud.example/membership",
    metadata: { tenant_id: "t1", membership_id: "mem_1", plan_id: "plan_1" },
    clientReferenceId: "mem_1",
    idempotencyKey: "checkout-mem_1",
    locale: "en",
  };

  it("creates a subscription-mode session on the connected account with Tymo's percent fee", async () => {
    client.checkout.sessions.create.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.test/c/cs_1" });
    expect(await provider.createSubscriptionCheckout(args)).toEqual({ sessionId: "cs_1", url: "https://checkout.stripe.test/c/cs_1" });
    expect(client.checkout.sessions.create).toHaveBeenCalledWith(
      {
        mode: "subscription",
        line_items: [{ price: "price_1", quantity: 1 }],
        customer_email: "member@example.com",
        client_reference_id: "mem_1",
        success_url: args.successUrl,
        cancel_url: args.cancelUrl,
        metadata: args.metadata,
        subscription_data: { application_fee_percent: 2.75, metadata: args.metadata, billing_mode: { type: "flexible" } },
        locale: "en",
      },
      { stripeAccount: ACCT, idempotencyKey: "checkout-mem_1" },
    );
  });

  it("omits a zero fee and fails loudly without a hosted URL", async () => {
    client.checkout.sessions.create.mockResolvedValue({ id: "cs_2", url: null });
    await expect(provider.createSubscriptionCheckout({ ...args, applicationFeePercent: 0, locale: undefined })).rejects.toThrow(/Checkout URL/);
    const [params] = client.checkout.sessions.create.mock.calls[0];
    expect(params.subscription_data).not.toHaveProperty("application_fee_percent");
    expect(params).not.toHaveProperty("locale");
  });
});

describe("Billing reads", () => {
  it("reads Checkout sessions and subscriptions on the connected account", async () => {
    client.checkout.sessions.retrieve.mockResolvedValue({ id: "cs_1", status: "complete", payment_status: "paid", mode: "subscription", subscription: "sub_1", customer: "cus_1", metadata: {} });
    client.subscriptions.retrieve.mockResolvedValue(subscriptionFixture());
    expect((await provider.getCheckoutSession({ stripeAccountId: ACCT, sessionId: "cs_1" })).subscriptionId).toBe("sub_1");
    expect(client.checkout.sessions.retrieve).toHaveBeenCalledWith("cs_1", {}, { stripeAccount: ACCT });
    expect((await provider.getSubscription({ stripeAccountId: ACCT, subscriptionId: "sub_1" })).currentPeriodEnd).toEqual(new Date((T0 + 30 * 86400) * 1000));
    expect(client.subscriptions.retrieve).toHaveBeenCalledWith("sub_1", {}, { stripeAccount: ACCT });
  });

  it("expands invoice payments and reads a failed renewal's decline reason from its PaymentIntent", async () => {
    client.invoices.retrieve.mockResolvedValue({
      id: "in_1",
      status: "open",
      attempt_count: 1,
      amount_due: 4500,
      amount_paid: 0,
      currency: "usd",
      created: T0,
      period_start: T0,
      period_end: T0,
      parent: { subscription_details: { subscription: "sub_1" } },
      payments: { data: [{ is_default: true, payment: { type: "payment_intent", payment_intent: "pi_inv" } }] },
    });
    client.paymentIntents.retrieve.mockResolvedValue({ id: "pi_inv", last_payment_error: { message: "Your card was declined." } });
    const info = await provider.getInvoice({ stripeAccountId: ACCT, invoiceId: "in_1" });
    expect(client.invoices.retrieve).toHaveBeenCalledWith("in_1", { expand: ["payments"] }, { stripeAccount: ACCT });
    expect(client.paymentIntents.retrieve).toHaveBeenCalledWith("pi_inv", {}, { stripeAccount: ACCT });
    expect(info).toMatchObject({ subscriptionId: "sub_1", paymentIntentId: "pi_inv", lastPaymentError: "Your card was declined." });
  });

  it("doesn't look up a PaymentIntent for a paid invoice", async () => {
    client.invoices.retrieve.mockResolvedValue({ id: "in_2", status: "paid", attempt_count: 1, created: T0, payments: { data: [{ is_default: true, payment: { type: "payment_intent", payment_intent: "pi_2" } }] } });
    await provider.getInvoice({ stripeAccountId: ACCT, invoiceId: "in_2" });
    expect(client.paymentIntents.retrieve).not.toHaveBeenCalled();
  });
});

describe("setCancelAtPeriodEnd", () => {
  it("requests cancellation at period end with the idempotency key", async () => {
    client.subscriptions.update.mockResolvedValue(subscriptionFixture({ cancel_at_period_end: false, cancel_at: T0 + 30 * 86400 }));
    const info = await provider.setCancelAtPeriodEnd({ stripeAccountId: ACCT, subscriptionId: "sub_1", cancelAtPeriodEnd: true, idempotencyKey: "cape-1" });
    expect(client.subscriptions.update).toHaveBeenCalledWith("sub_1", { cancel_at_period_end: true }, { stripeAccount: ACCT, idempotencyKey: "cape-1" });
    // Flexible billing mode reports it as cancel_at.
    expect(info.cancelAtPeriodEnd).toBe(true);
  });

  it("undoes a flexible-mode cancel_at by clearing cancel_at", async () => {
    client.subscriptions.retrieve.mockResolvedValue(subscriptionFixture({ cancel_at_period_end: false, cancel_at: T0 + 30 * 86400 }));
    client.subscriptions.update.mockResolvedValue(subscriptionFixture());
    const info = await provider.setCancelAtPeriodEnd({ stripeAccountId: ACCT, subscriptionId: "sub_1", cancelAtPeriodEnd: false, idempotencyKey: "uncape-1" });
    expect(client.subscriptions.update).toHaveBeenCalledTimes(1);
    expect(client.subscriptions.update).toHaveBeenCalledWith("sub_1", { cancel_at: "" }, { stripeAccount: ACCT, idempotencyKey: "uncape-1-clear-cancel-at" });
    expect(info.cancelAtPeriodEnd).toBe(false);
  });

  it("undoes a classic cancel_at_period_end, clearing a leftover cancel_at only if Stripe kept one", async () => {
    client.subscriptions.retrieve.mockResolvedValue(subscriptionFixture({ cancel_at_period_end: true, cancel_at: T0 + 30 * 86400 }));
    client.subscriptions.update.mockResolvedValueOnce(subscriptionFixture());
    const info = await provider.setCancelAtPeriodEnd({ stripeAccountId: ACCT, subscriptionId: "sub_1", cancelAtPeriodEnd: false, idempotencyKey: "uncape-2" });
    expect(client.subscriptions.update).toHaveBeenCalledTimes(1);
    expect(client.subscriptions.update).toHaveBeenCalledWith("sub_1", { cancel_at_period_end: false }, { stripeAccount: ACCT, idempotencyKey: "uncape-2" });
    expect(info.cancelAtPeriodEnd).toBe(false);
  });

  it("does nothing when no cancellation is pending", async () => {
    client.subscriptions.retrieve.mockResolvedValue(subscriptionFixture());
    await provider.setCancelAtPeriodEnd({ stripeAccountId: ACCT, subscriptionId: "sub_1", cancelAtPeriodEnd: false, idempotencyKey: "uncape-3" });
    expect(client.subscriptions.update).not.toHaveBeenCalled();
  });
});

describe("cancelSubscriptionNow", () => {
  it("cancels immediately without proration", async () => {
    client.subscriptions.cancel.mockResolvedValue(subscriptionFixture({ status: "canceled", ended_at: T0, canceled_at: T0 }));
    const info = await provider.cancelSubscriptionNow({ stripeAccountId: ACCT, subscriptionId: "sub_1", idempotencyKey: "cancel-1" });
    expect(client.subscriptions.cancel).toHaveBeenCalledWith("sub_1", { prorate: false, invoice_now: false }, { stripeAccount: ACCT, idempotencyKey: "cancel-1" });
    expect(info).toMatchObject({ status: "canceled", endedAt: new Date(T0 * 1000) });
  });

  it("reports an already-canceled subscription as done", async () => {
    client.subscriptions.cancel.mockRejectedValue(stripeError("StripeInvalidRequestError", "", "already canceled"));
    client.subscriptions.retrieve.mockResolvedValue(subscriptionFixture({ status: "canceled", ended_at: T0 }));
    expect((await provider.cancelSubscriptionNow({ stripeAccountId: ACCT, subscriptionId: "sub_1", idempotencyKey: "cancel-2" })).status).toBe("canceled");
  });

  it("rethrows when the subscription is still live", async () => {
    client.subscriptions.cancel.mockRejectedValue(stripeError("StripeInvalidRequestError", "", "nope"));
    client.subscriptions.retrieve.mockResolvedValue(subscriptionFixture());
    await expect(provider.cancelSubscriptionNow({ stripeAccountId: ACCT, subscriptionId: "sub_1", idempotencyKey: "cancel-3" })).rejects.toThrow("nope");
  });
});

describe("Billing Portal", () => {
  const args = { stripeAccountId: ACCT, existingId: null, businessName: "Redbud Soccer Complex", returnUrl: "https://redbud.example/membership" };

  it("creates a configuration on the connected account: card updates, invoices, cancel at period end, no plan switching", async () => {
    client.billingPortal.configurations.create.mockResolvedValue({ id: "bpc_1" });
    expect(await provider.ensurePortalConfiguration(args)).toEqual({ configurationId: "bpc_1" });
    expect(client.billingPortal.configurations.retrieve).not.toHaveBeenCalled();
    expect(client.billingPortal.configurations.create).toHaveBeenCalledWith(
      {
        business_profile: { headline: "Redbud Soccer Complex membership" },
        default_return_url: "https://redbud.example/membership",
        features: {
          payment_method_update: { enabled: true },
          subscription_cancel: { enabled: true, mode: "at_period_end" },
          invoice_history: { enabled: true },
          subscription_update: { enabled: false },
          customer_update: { enabled: false },
        },
        metadata: { managed_by: "tymo" },
      },
      { stripeAccount: ACCT },
    );
  });

  it("reuses an active configuration and replaces an inactive or missing one", async () => {
    client.billingPortal.configurations.retrieve.mockResolvedValueOnce({ id: "bpc_1", active: true });
    expect(await provider.ensurePortalConfiguration({ ...args, existingId: "bpc_1" })).toEqual({ configurationId: "bpc_1" });
    expect(client.billingPortal.configurations.retrieve).toHaveBeenCalledWith("bpc_1", {}, { stripeAccount: ACCT });
    expect(client.billingPortal.configurations.create).not.toHaveBeenCalled();

    client.billingPortal.configurations.retrieve.mockResolvedValueOnce({ id: "bpc_1", active: false });
    client.billingPortal.configurations.create.mockResolvedValueOnce({ id: "bpc_2" });
    expect(await provider.ensurePortalConfiguration({ ...args, existingId: "bpc_1" })).toEqual({ configurationId: "bpc_2" });

    client.billingPortal.configurations.retrieve.mockRejectedValueOnce(stripeError("StripeInvalidRequestError", "resource_missing", "No such configuration"));
    client.billingPortal.configurations.create.mockResolvedValueOnce({ id: "bpc_3" });
    expect(await provider.ensurePortalConfiguration({ ...args, existingId: "bpc_gone" })).toEqual({ configurationId: "bpc_3" });

    client.billingPortal.configurations.retrieve.mockRejectedValueOnce(stripeError("StripeConnectionError", "", "timeout"));
    await expect(provider.ensurePortalConfiguration({ ...args, existingId: "bpc_1" })).rejects.toThrow("timeout");
  });

  it("opens a portal session with the facility's configuration", async () => {
    client.billingPortal.sessions.create.mockResolvedValue({ url: "https://billing.stripe.test/p/session/x" });
    expect(await provider.createPortalSession({ stripeAccountId: ACCT, customerId: "cus_1", returnUrl: args.returnUrl, configurationId: "bpc_1" })).toEqual({
      url: "https://billing.stripe.test/p/session/x",
    });
    expect(client.billingPortal.sessions.create).toHaveBeenCalledWith(
      { customer: "cus_1", return_url: args.returnUrl, configuration: "bpc_1" },
      { stripeAccount: ACCT },
    );
    await provider.createPortalSession({ stripeAccountId: ACCT, customerId: "cus_1", returnUrl: args.returnUrl, configurationId: null });
    expect(client.billingPortal.sessions.create.mock.calls[1][0]).not.toHaveProperty("configuration");
  });
});
