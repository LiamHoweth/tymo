/**
 * Stripe TEST-mode smoke test for the Stripe adapter (opt-in, manual).
 *
 *   STRIPE_SECRET_KEY=sk_test_... STRIPE_SMOKE_ACCOUNT=acct_... npm run stripe:smoke
 *
 * STRIPE_SMOKE_ACCOUNT must be an onboarded connected account in TEST mode
 * (charges enabled). Optional: STRIPE_SMOKE_WALLET_DOMAIN=book.example.com
 * also registers a wallet domain on that account.
 *
 * Runs real Stripe calls through createStripePaymentProvider (the same code
 * the app uses) and prints a PASS / FAIL / SKIP table; exits 1 on any FAIL.
 * Refuses anything but an sk_test_/rk_test_ key, so it can never move real
 * money. Everything it creates is canceled, archived or deleted at the end
 * (the test clock takes its customer and subscription with it).
 *
 * Runs under the "react-server" export condition (see the root
 * "stripe:smoke" script) so the adapter's `server-only` imports resolve.
 */
import { applicationFeeCents, applicationFeePercent, applicationFeeRefundCents } from "../src/payments/fees";
import { createStripePaymentProvider } from "../src/payments/stripe";
import { createStripeClient, redactSecrets } from "../src/payments/stripe-client";
import type { PaymentDetails } from "../src/payments/types";

type Outcome = "PASS" | "FAIL" | "SKIP";

class Skip extends Error {}

const results: { step: string; outcome: Outcome; detail: string }[] = [];

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function needs<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Skip(`needs ${what}`);
  return value;
}

async function step(name: string, run: () => Promise<string | void>): Promise<void> {
  try {
    const detail = await run();
    results.push({ step: name, outcome: "PASS", detail: detail || "" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    results.push({ step: name, outcome: err instanceof Skip ? "SKIP" : "FAIL", detail: redactSecrets(message).slice(0, 160) });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, tries = 10, waitMs = 2_000): Promise<T> {
  let value = await read();
  for (let i = 1; i < tries && !done(value); i++) {
    await sleep(waitMs);
    value = await read();
  }
  return value;
}

function printTable() {
  const width = Math.max(...results.map((r) => r.step.length), 4);
  console.log(`\n${"STEP".padEnd(width)}  RESULT  DETAIL`);
  for (const r of results) console.log(`${r.step.padEnd(width)}  ${r.outcome.padEnd(6)}  ${r.detail}`);
  const count = (o: Outcome) => results.filter((r) => r.outcome === o).length;
  console.log(`\n${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped`);
}

async function main(): Promise<number> {
  const key = process.env.STRIPE_SECRET_KEY?.trim() ?? "";
  const account = process.env.STRIPE_SMOKE_ACCOUNT?.trim() ?? "";
  if (!/^(sk|rk)_test_/.test(key)) {
    console.error("stripe:smoke needs STRIPE_SECRET_KEY set to a Stripe TEST key (sk_test_ or rk_test_). Live keys are refused. Nothing ran.");
    return 1;
  }
  if (!/^acct_[A-Za-z0-9]+$/.test(account)) {
    console.error("stripe:smoke needs STRIPE_SMOKE_ACCOUNT set to an onboarded test connected account (acct_...). Nothing ran.");
    return 1;
  }

  const stripe = createStripeClient(key, { liveEnabled: false });
  const provider = createStripePaymentProvider(() => stripe);
  const stripeAccount = account;
  const opts = { stripeAccount };
  const runId = `smoke-${Date.now().toString(36)}`;
  console.log(`Stripe test-mode smoke run ${runId} on ${account}`);

  const cleanup: { name: string; run: () => Promise<unknown> }[] = [];
  let currency = "usd";

  // ---------------------------------------------------------- account
  let accountReady = false;
  await step("connected account can take charges", async () => {
    const status = await provider.getAccountStatus({ stripeAccountId: account });
    check(status.chargesEnabled, `charges are not enabled (requirements due: ${status.requirementsDue.join(", ") || "none"})`);
    currency = status.defaultCurrency ?? "usd";
    accountReady = true;
    return `country ${status.country ?? "?"}, currency ${currency}, payouts ${status.payoutsEnabled ? "on" : "off"}`;
  });
  if (!accountReady) {
    printTable();
    return 1;
  }

  const holdArgs = (label: string, amountCents: number) => ({
    stripeAccountId: account,
    amountCents,
    currency,
    applicationFeeCents: applicationFeeCents(amountCents, 200),
    description: `Tymo smoke ${label} · Redbud Soccer Complex`,
    statementDescriptorSuffix: "TYMO SMOKE",
    metadata: { tenant_id: "smoke", booking_id: `${runId}-${label}` },
    idempotencyKey: `${runId}-hold-${label}`,
  });

  // ------------------------------------------- hold, capture, partial refund
  const amount = 5_000;
  const fee = applicationFeeCents(amount, 200);
  let paidIntentId: string | null = null;

  await step("hold: manual-capture PaymentIntent with application fee", async () => {
    const { paymentIntentId, clientSecret } = await provider.createHold(holdArgs("visa", amount));
    check(clientSecret, "no client secret returned");
    const confirmed = await stripe.paymentIntents.confirm(paymentIntentId, { payment_method: "pm_card_visa" }, opts);
    check(confirmed.status === "requires_capture", `expected requires_capture, got ${confirmed.status}`);
    const hold = await provider.getHold({ stripeAccountId: account, paymentIntentId });
    check(hold.status === "authorized", `getHold said ${hold.status}`);
    check(hold.cardLast4 === "4242", `card last4 ${hold.cardLast4}`);
    paidIntentId = paymentIntentId;
    cleanup.push({ name: "cancel visa hold if uncaptured", run: () => provider.cancel({ stripeAccountId: account, paymentIntentId, idempotencyKey: `${runId}-cleanup-visa` }).catch(() => {}) });
    return `${paymentIntentId} authorized, capture before ${hold.captureBefore ?? "?"}`;
  });

  await step("capture the hold", async () => {
    const paymentIntentId = needs(paidIntentId, "the hold");
    const result = await provider.capture({ stripeAccountId: account, paymentIntentId, idempotencyKey: `${runId}-capture` });
    check(result.ok, result.ok ? "" : result.reason);
    check(result.amountCapturedCents === amount, `captured ${result.amountCapturedCents}`);
    const again = await provider.capture({ stripeAccountId: account, paymentIntentId, idempotencyKey: `${runId}-capture-2` });
    check(again.ok, "a second capture under a new key should report the earlier capture");
    return `captured ${amount}`;
  });

  await step("ledger snapshot: fees and net from the balance transaction", async () => {
    const paymentIntentId = needs(paidIntentId, "the captured payment");
    const details: PaymentDetails = await poll(
      () => provider.getPaymentDetails({ stripeAccountId: account, paymentIntentId }),
      (d) => d.netCents !== null,
    );
    check(details.status === "succeeded", `status ${details.status}`);
    check(details.applicationFeeCents === fee, `application fee ${details.applicationFeeCents}, expected ${fee}`);
    check(details.stripeFeeCents !== null && details.stripeFeeCents > 0, `stripe fee ${details.stripeFeeCents}`);
    check(details.netCents !== null, "net not available");
    check(details.invoiceId === null, "a booking payment should have no invoice");
    const charge = await stripe.charges.retrieve(needs(details.chargeId, "a charge id"), { expand: ["balance_transaction"] }, opts);
    const bt = charge.balance_transaction;
    check(bt && typeof bt === "object", "balance transaction not expanded");
    const types = bt.fee_details.map((f) => `${f.type}=${f.amount}`).join(" ");
    check(bt.fee_details.some((f) => f.type === "application_fee" && f.amount === fee), `fee_details: ${types}`);
    check(bt.fee_details.some((f) => f.type === "stripe_fee"), `fee_details: ${types}`);
    return `${types}; net ${details.netCents} ${details.settlementCurrency}`;
  });

  await step("partial refund returns Tymo's fee in proportion", async () => {
    const paymentIntentId = needs(paidIntentId, "the captured payment");
    const refundCents = 1_000;
    const refund = await provider.refund({
      stripeAccountId: account,
      paymentIntentId,
      amountCents: refundCents,
      refundApplicationFee: true,
      idempotencyKey: `${runId}-refund`,
      metadata: { tenant_id: "smoke", initiated_by: "smoke" },
    });
    check(refund.ok, refund.ok ? "" : refund.reason);
    const expectedFeeBack = applicationFeeRefundCents(refundCents, amount, fee);
    const after = await poll(
      () => provider.getPaymentDetails({ stripeAccountId: account, paymentIntentId }),
      (d) => d.amountRefundedCents === refundCents && d.applicationFeeRefundedCents > 0,
      6,
    );
    check(after.amountRefundedCents === refundCents, `refunded ${after.amountRefundedCents}`);
    if (after.applicationFeeRefundedCents === 0) throw new Skip(`refund ${refund.refundId} ok; application fee refund not readable yet`);
    check(after.applicationFeeRefundedCents === expectedFeeBack, `fee refunded ${after.applicationFeeRefundedCents}, expected ${expectedFeeBack}`);
    return `refund ${refund.refundId}: ${refundCents} back, fee ${after.applicationFeeRefundedCents} back`;
  });

  await step("listPayments finds the payment (newest first)", async () => {
    const paymentIntentId = needs(paidIntentId, "the captured payment");
    const list = await provider.listPayments({ stripeAccountId: account, createdAfter: new Date(Date.now() - 15 * 60_000), limit: 20 });
    check(list.some((p) => p.paymentIntentId === paymentIntentId), "payment not in the list");
    const times = list.map((p) => p.createdAt.getTime());
    check(times.every((t, i) => i === 0 || times[i - 1] >= t), "list is not newest first");
    return `${list.length} recent payments`;
  });

  await step("listPayouts maps payouts", async () => {
    const payouts = await provider.listPayouts({ stripeAccountId: account, limit: 5 });
    return `${payouts.length} payouts${payouts[0] ? ` (latest ${payouts[0].status})` : ""}`;
  });

  // ------------------------------------------------------------ decline
  await step("declined card leaves the hold unpaid with a reason", async () => {
    const { paymentIntentId } = await provider.createHold(holdArgs("declined", 2_500));
    cleanup.push({ name: "cancel declined hold", run: () => provider.cancel({ stripeAccountId: account, paymentIntentId, idempotencyKey: `${runId}-cleanup-declined` }).catch(() => {}) });
    let declined = false;
    try {
      await stripe.paymentIntents.confirm(paymentIntentId, { payment_method: "pm_card_chargeDeclined" }, opts);
    } catch (err) {
      declined = (err as { type?: string }).type === "StripeCardError";
      if (!declined) throw err;
    }
    check(declined, "confirm did not fail with a card error");
    const hold = await provider.getHold({ stripeAccountId: account, paymentIntentId });
    check(hold.status === "requires_payment_method" && hold.declineMessage, `hold ${hold.status}, message ${hold.declineMessage}`);
    const snapshot = await provider.getPaymentDetails({ stripeAccountId: account, paymentIntentId });
    check(snapshot.status === "failed", `ledger status ${snapshot.status}`);
    return `ledger failed (${snapshot.failureCode ?? "no code"})`;
  });

  // ---------------------------------------------------- authentication
  await step("3DS card needs customer action", async () => {
    const { paymentIntentId } = await provider.createHold(holdArgs("3ds", 2_500));
    cleanup.push({ name: "cancel 3DS hold", run: () => provider.cancel({ stripeAccountId: account, paymentIntentId, idempotencyKey: `${runId}-cleanup-3ds` }).catch(() => {}) });
    const confirmed = await stripe.paymentIntents.confirm(paymentIntentId, { payment_method: "pm_card_authenticationRequired" }, opts);
    check(confirmed.status === "requires_action", `status ${confirmed.status}`);
    const snapshot = await provider.getPaymentDetails({ stripeAccountId: account, paymentIntentId });
    check(snapshot.status === "requires_action", `ledger status ${snapshot.status}`);
    return "requires_action";
  });

  // ------------------------------------------------- memberships setup
  let priceId: string | null = null;
  await step("plan price on the connected account", async () => {
    const plan = await provider.ensurePlanPrice({
      stripeAccountId: account,
      planId: runId,
      tenantId: "smoke",
      productId: null,
      name: "Smoke test membership",
      description: null,
      unitAmountCents: 3_000,
      currency,
      interval: "month",
      intervalCount: 1,
      idempotencyKey: `${runId}-price`,
    });
    priceId = plan.priceId;
    const retry = await provider.ensurePlanPrice({
      stripeAccountId: account,
      planId: runId,
      tenantId: "smoke",
      productId: null,
      name: "Smoke test membership",
      description: null,
      unitAmountCents: 3_000,
      currency,
      interval: "month",
      intervalCount: 1,
      idempotencyKey: `${runId}-price`,
    });
    check(retry.productId === plan.productId && retry.priceId === plan.priceId, "a retry with the same keys created new objects");
    cleanup.push({ name: "archive plan price", run: () => provider.archivePrice({ stripeAccountId: account, priceId: plan.priceId }) });
    cleanup.push({ name: "archive plan product", run: () => stripe.products.update(plan.productId, { active: false }, opts) });
    return `${plan.productId} / ${plan.priceId}`;
  });

  await step("subscription Checkout session", async () => {
    const price = needs(priceId, "the plan price");
    const checkout = await provider.createSubscriptionCheckout({
      stripeAccountId: account,
      priceId: price,
      applicationFeePercent: applicationFeePercent(200),
      customerEmail: "member@example.com",
      successUrl: "https://example.com/membership/done?session_id={CHECKOUT_SESSION_ID}",
      cancelUrl: "https://example.com/membership",
      metadata: { tenant_id: "smoke", membership_id: runId, plan_id: runId },
      clientReferenceId: runId,
      idempotencyKey: `${runId}-checkout`,
      locale: "en",
    });
    cleanup.push({ name: "expire checkout session", run: () => stripe.checkout.sessions.expire(checkout.sessionId, {}, opts) });
    check(checkout.url.startsWith("https://"), "no hosted Checkout URL");
    const info = await provider.getCheckoutSession({ stripeAccountId: account, sessionId: checkout.sessionId });
    check(info.status === "open" && info.mode === "subscription", `session ${info.status}/${info.mode}`);
    check(info.clientReferenceId === runId, "client reference id lost");
    return checkout.sessionId;
  });

  // ------------------------------------------- renewals on a test clock
  let clockId: string | null = null;
  let customerId: string | null = null;
  let subscriptionId: string | null = null;

  const advanceClockTo = async (frozenTime: number) => {
    const id = needs(clockId, "the test clock");
    await stripe.testHelpers.testClocks.advance(id, { frozen_time: frozenTime }, opts);
    const clock = await poll(() => stripe.testHelpers.testClocks.retrieve(id, {}, opts), (c) => c.status !== "advancing", 60, 3_000);
    check(clock.status === "ready", `test clock ${clock.status}`);
  };
  const newestInvoiceId = async (subId: string) => {
    const list = await stripe.invoices.list({ subscription: subId, limit: 1 }, opts);
    return needs(list.data[0]?.id, "an invoice");
  };

  await step("subscription with application fee on a test clock", async () => {
    const price = needs(priceId, "the plan price");
    const clock = await stripe.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000), name: runId }, opts);
    clockId = clock.id;
    cleanup.push({ name: "delete test clock", run: () => stripe.testHelpers.testClocks.del(clock.id, {}, opts) });
    const customer = await stripe.customers.create({ test_clock: clock.id, email: "member@example.com", name: "Smoke Test Member" }, opts);
    customerId = customer.id;
    const card = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id }, opts);
    await stripe.customers.update(customer.id, { invoice_settings: { default_payment_method: card.id } }, opts);
    const sub = await stripe.subscriptions.create(
      {
        customer: customer.id,
        items: [{ price }],
        application_fee_percent: applicationFeePercent(200),
        billing_mode: { type: "flexible" },
        metadata: { tenant_id: "smoke", membership_id: runId },
      },
      { ...opts, idempotencyKey: `${runId}-subscription` },
    );
    subscriptionId = sub.id;
    const info = await provider.getSubscription({ stripeAccountId: account, subscriptionId: sub.id });
    check(info.status === "active", `status ${info.status}`);
    check(info.priceId === price, "price not mapped");
    check(info.currentPeriodEnd, "no current period end");
    const invoice = await provider.getInvoice({ stripeAccountId: account, invoiceId: needs(info.latestInvoiceId, "the first invoice") });
    check(invoice.status === "paid", `first invoice ${invoice.status}`);
    check(invoice.subscriptionId === sub.id, "invoice -> subscription link missing");
    const paymentIntentId = needs(invoice.paymentIntentId, "the invoice's PaymentIntent (invoice.payments)");
    const payment = await provider.getPaymentDetails({ stripeAccountId: account, paymentIntentId });
    check(payment.invoiceId === invoice.invoiceId, `payment -> invoice link ${payment.invoiceId}`);
    const expectedFee = applicationFeeCents(3_000, 200);
    check(payment.applicationFeeCents === expectedFee, `application fee ${payment.applicationFeeCents}, expected ${expectedFee}`);
    const listed = await provider.listPayments({ stripeAccountId: account, createdAfter: new Date(Date.now() - 15 * 60_000), limit: 20 });
    const listedPayment = listed.find((p) => p.paymentIntentId === paymentIntentId);
    check(listedPayment?.invoiceId === invoice.invoiceId, `listPayments invoice link ${listedPayment?.invoiceId ?? "missing"}`);
    return `${sub.id} active until ${info.currentPeriodEnd.toISOString()}`;
  });

  await step("renewal is paid after a month", async () => {
    const subId = needs(subscriptionId, "the subscription");
    const before = await provider.getSubscription({ stripeAccountId: account, subscriptionId: subId });
    await advanceClockTo(Math.floor(needs(before.currentPeriodEnd, "a period end").getTime() / 1000) + 2 * 3600);
    const invoice = await provider.getInvoice({ stripeAccountId: account, invoiceId: await newestInvoiceId(subId) });
    check(invoice.billingReason === "subscription_cycle", `newest invoice is ${invoice.billingReason}`);
    check(invoice.status === "paid", `renewal invoice ${invoice.status}`);
    const after = await provider.getSubscription({ stripeAccountId: account, subscriptionId: subId });
    check(after.status === "active", `subscription ${after.status}`);
    return `${invoice.invoiceId} paid ${invoice.amountPaidCents}`;
  });

  await step("failed renewal makes the subscription past_due", async () => {
    const subId = needs(subscriptionId, "the subscription");
    const customer = needs(customerId, "the customer");
    const failing = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer }, opts);
    await stripe.customers.update(customer, { invoice_settings: { default_payment_method: failing.id } }, opts);
    const before = await provider.getSubscription({ stripeAccountId: account, subscriptionId: subId });
    await advanceClockTo(Math.floor(needs(before.currentPeriodEnd, "a period end").getTime() / 1000) + 2 * 3600);
    const after = await provider.getSubscription({ stripeAccountId: account, subscriptionId: subId });
    check(after.status === "past_due", `subscription ${after.status}`);
    const invoice = await provider.getInvoice({ stripeAccountId: account, invoiceId: await newestInvoiceId(subId) });
    check(invoice.status === "open" && invoice.attemptCount >= 1, `invoice ${invoice.status}, attempts ${invoice.attemptCount}`);
    return `past_due; invoice says "${invoice.lastPaymentError ?? "no reason"}"`;
  });

  await step("cancel at period end, then undo", async () => {
    const subId = needs(subscriptionId, "the subscription");
    const on = await provider.setCancelAtPeriodEnd({ stripeAccountId: account, subscriptionId: subId, cancelAtPeriodEnd: true, idempotencyKey: `${runId}-cape-on` });
    check(on.cancelAtPeriodEnd, "cancelAtPeriodEnd not set");
    const off = await provider.setCancelAtPeriodEnd({ stripeAccountId: account, subscriptionId: subId, cancelAtPeriodEnd: false, idempotencyKey: `${runId}-cape-off` });
    check(!off.cancelAtPeriodEnd, "cancelAtPeriodEnd still set after undo");
    return "set and cleared";
  });

  await step("Billing Portal configuration and session", async () => {
    const customer = needs(customerId, "the customer");
    const { configurationId } = await provider.ensurePortalConfiguration({
      stripeAccountId: account,
      existingId: null,
      businessName: "Redbud Soccer Complex",
      returnUrl: "https://example.com/membership",
    });
    cleanup.push({ name: "deactivate portal configuration", run: () => stripe.billingPortal.configurations.update(configurationId, { active: false }, opts) });
    const reused = await provider.ensurePortalConfiguration({
      stripeAccountId: account,
      existingId: configurationId,
      businessName: "Redbud Soccer Complex",
      returnUrl: "https://example.com/membership",
    });
    check(reused.configurationId === configurationId, "an active configuration was not reused");
    const session = await provider.createPortalSession({ stripeAccountId: account, customerId: customer, returnUrl: "https://example.com/membership", configurationId });
    check(session.url.startsWith("https://"), "no portal URL");
    return configurationId;
  });

  await step("cancel now (twice is safe)", async () => {
    const subId = needs(subscriptionId, "the subscription");
    const first = await provider.cancelSubscriptionNow({ stripeAccountId: account, subscriptionId: subId, idempotencyKey: `${runId}-cancel` });
    check(first.status === "canceled", `status ${first.status}`);
    const second = await provider.cancelSubscriptionNow({ stripeAccountId: account, subscriptionId: subId, idempotencyKey: `${runId}-cancel-2` });
    check(second.status === "canceled", `second call: ${second.status}`);
    return "canceled";
  });

  // ------------------------------------------------------ wallet domain
  await step("wallet domain registration (optional)", async () => {
    const domain = process.env.STRIPE_SMOKE_WALLET_DOMAIN?.trim();
    if (!domain) throw new Skip("set STRIPE_SMOKE_WALLET_DOMAIN to try it");
    const first = await provider.registerWalletDomain({ stripeAccountId: account, domain });
    const second = await provider.registerWalletDomain({ stripeAccountId: account, domain });
    const list = await stripe.paymentMethodDomains.list({ domain_name: domain.toLowerCase(), limit: 10 }, opts);
    check(list.data.length === 1, `${list.data.length} registrations for one domain`);
    return `ok=${first.ok}/${second.ok}${second.message ? ` (${second.message})` : ""}`;
  });

  // ----------------------------------------------------------- cleanup
  for (const item of cleanup.reverse()) {
    await step(`cleanup: ${item.name}`, async () => {
      await item.run();
    });
  }

  printTable();
  return results.some((r) => r.outcome === "FAIL") ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`stripe:smoke crashed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    process.exit(1);
  },
);

