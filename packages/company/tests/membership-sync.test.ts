import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { eq } from "drizzle-orm";
import { auditLog, memberships, paymentTransactions } from "@tymo/db/schema";
import { applyPaymentEvents } from "@tymo/platform/payments/sync";
import { paymentErrorWords } from "@tymo/platform/payments/sync-billing";
import type { InvoiceInfo, PaymentDetails, SubscriptionInfo } from "@tymo/platform/payments/types";
import { getPublicMembership } from "@tymo/company/memberships";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";
import { event, join, ledgerFor, makePlan, membershipByToken, startJoin } from "./helpers/memberships";

const NOW = new Date("2026-12-01T15:00:00Z");
const ACCT = "acct_fake_redbud";
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

let h: DbHandle;
let seeded: SeedResult;

beforeAll(async () => {
  h = await setupTestDb();
});
beforeEach(async () => {
  vi.setSystemTime(NOW);
  seeded = await resetAndSeed(h, { now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await teardownTestDb(h);
});

function subscription(over: Partial<SubscriptionInfo> & { subscriptionId: string }): SubscriptionInfo {
  return {
    customerId: "cus_test_1",
    status: "active",
    priceId: "price_test_1",
    currentPeriodStart: NOW,
    currentPeriodEnd: new Date("2027-01-01T15:00:00Z"),
    cancelAtPeriodEnd: false,
    canceledAt: null,
    endedAt: null,
    latestInvoiceId: null,
    metadata: {},
    ...over,
  };
}

function invoice(over: Partial<InvoiceInfo> & { invoiceId: string; subscriptionId: string }): InvoiceInfo {
  return {
    customerId: "cus_test_1",
    status: "paid",
    amountDueCents: 4500,
    amountPaidCents: 4500,
    currency: "usd",
    paymentIntentId: null,
    hostedInvoiceUrl: null,
    attemptCount: 1,
    nextPaymentAttempt: null,
    billingReason: "subscription_cycle",
    lastPaymentError: null,
    periodStart: null,
    periodEnd: null,
    createdAt: NOW,
    ...over,
  };
}

function payment(over: Partial<PaymentDetails> & { paymentIntentId: string }): PaymentDetails {
  return {
    status: "succeeded",
    currency: "usd",
    amountCents: 4500,
    amountCapturedCents: 4500,
    amountRefundedCents: 0,
    applicationFeeCents: 90,
    applicationFeeRefundedCents: 0,
    stripeFeeCents: 161,
    netCents: 4249,
    settlementCurrency: "usd",
    chargeId: "ch_test_1",
    invoiceId: null,
    customerId: "cus_test_1",
    cardBrand: "visa",
    cardLast4: "4242",
    receiptUrl: null,
    failureCode: null,
    failureMessage: null,
    disputeStatus: null,
    description: "Subscription update",
    metadata: {},
    createdAt: NOW,
    livemode: false,
    ...over,
  };
}

/** An active membership with a known subscription id. */
async function activeMember(email = "member@example.com") {
  const planId = await makePlan(seeded.redbud);
  const { token } = await join(seeded.redbud, planId, undefined, { email });
  const m = await membershipByToken(h, token);
  return { token, m, subscriptionId: m.stripeSubscriptionId! };
}

describe("subscription snapshots", () => {
  it("an older snapshot never overwrites a newer one", async () => {
    const { token, m, subscriptionId } = await activeMember();
    const newer = event({ kind: "subscription", subscription: subscription({ subscriptionId, status: "active" }) }, { accountId: ACCT, observedAt: at(10) });
    const older = event(
      { kind: "subscription", subscription: subscription({ subscriptionId, status: "incomplete", currentPeriodEnd: null }) },
      { accountId: ACCT, observedAt: at(5) },
    );
    expect(await applyPaymentEvents([newer, older])).toEqual({ applied: 2, duplicates: 0, ignored: 0 });
    const after = await membershipByToken(h, token);
    expect(after.status).toBe("active");
    expect(after.stripeSyncedAt?.toISOString()).toBe(at(10).toISOString());
    expect(after.version).toBe(m.version + 1);
  });

  it("maps status, period and cancellation, and audits status changes", async () => {
    const { token, m, subscriptionId } = await activeMember();
    const end = new Date("2027-01-01T15:00:00Z");
    await applyPaymentEvents([
      event(
        { kind: "subscription", subscription: subscription({ subscriptionId, cancelAtPeriodEnd: true, canceledAt: at(1), currentPeriodEnd: end }) },
        { accountId: ACCT, observedAt: at(1) },
      ),
    ]);
    expect(await membershipByToken(h, token)).toMatchObject({ status: "active", cancelAtPeriodEnd: true });
    await applyPaymentEvents([
      event(
        { kind: "subscription", subscription: subscription({ subscriptionId, status: "canceled", canceledAt: at(1), endedAt: at(2), cancelAtPeriodEnd: true }) },
        { accountId: ACCT, observedAt: at(2), sourceType: "customer.subscription.deleted" },
      ),
    ]);
    const ended = await membershipByToken(h, token);
    expect(ended).toMatchObject({ status: "canceled", cancelAtPeriodEnd: false });
    expect(ended.endedAt?.toISOString()).toBe(at(2).toISOString());
    const audits = await h.db.select().from(auditLog).where(eq(auditLog.targetId, m.id));
    expect(audits.filter((a) => a.action === "membership.status").map((a) => (a.data as { to: string }).to).sort()).toEqual(["active", "canceled"]);
    expect(audits.some((a) => a.action === "membership.cancel_at_period_end" && a.actorType === "system")).toBe(true);
  });

  it("duplicate event ids apply once", async () => {
    const { token, subscriptionId } = await activeMember();
    const e = event(
      { kind: "invoice", invoice: invoice({ invoiceId: "in_dup", subscriptionId, paymentIntentId: "pi_dup" }) },
      { accountId: ACCT, observedAt: at(1), eventId: "evt_dup_1" },
    );
    expect(await applyPaymentEvents([e])).toEqual({ applied: 1, duplicates: 0, ignored: 0 });
    expect(await applyPaymentEvents([e, { ...e }])).toEqual({ applied: 0, duplicates: 2, ignored: 0 });
    const m = await membershipByToken(h, token);
    expect((await ledgerFor(h, seeded.redbud.tenantId, m.id)).filter((l) => l.stripePaymentIntentId === "pi_dup")).toHaveLength(1);
  });

  it("ignores a subscription whose metadata points at another facility's membership", async () => {
    const cedarPlan = await makePlan(seeded.cedar);
    const cedar = await startJoin(seeded.cedar, cedarPlan, { email: "cedar.member@example.com" });
    const cedarMember = await membershipByToken(h, cedar.token);
    const evil = event(
      {
        kind: "subscription",
        subscription: subscription({ subscriptionId: "sub_attacker", metadata: { membership_id: cedarMember.id, tenant_id: seeded.cedar.tenantId } }),
      },
      { accountId: ACCT, observedAt: at(1) },
    );
    await applyPaymentEvents([evil]);
    const after = await membershipByToken(h, cedar.token);
    expect(after).toMatchObject({ status: "pending", stripeSubscriptionId: null, version: cedarMember.version });
    const redbudRows = await h.db.select().from(memberships).where(eq(memberships.stripeSubscriptionId, "sub_attacker"));
    expect(redbudRows).toHaveLength(0);
  });

  it("a checkout session can't take over another membership", async () => {
    const planId = await makePlan(seeded.redbud);
    const first = await startJoin(seeded.redbud, planId, { email: "one@example.com" });
    const m = await membershipByToken(h, first.token);
    await applyPaymentEvents([
      event(
        {
          kind: "checkout",
          session: {
            sessionId: "cs_other",
            status: "complete",
            paymentStatus: "paid",
            mode: "subscription",
            customerId: "cus_x",
            subscriptionId: "sub_x",
            paymentIntentId: null,
            clientReferenceId: m.id,
            metadata: { membership_id: m.id },
            url: null,
          },
        },
        { accountId: ACCT, observedAt: at(1) },
      ),
    ]);
    expect(await membershipByToken(h, first.token)).toMatchObject({ status: "pending", stripeSubscriptionId: null });
  });

  it("an expired checkout expires a pending membership", async () => {
    const planId = await makePlan(seeded.redbud);
    const started = await startJoin(seeded.redbud, planId);
    const m = await membershipByToken(h, started.token);
    await applyPaymentEvents([
      event(
        {
          kind: "checkout",
          session: {
            sessionId: started.sessionId,
            status: "expired",
            paymentStatus: "unpaid",
            mode: "subscription",
            customerId: null,
            subscriptionId: null,
            paymentIntentId: null,
            clientReferenceId: m.id,
            metadata: {},
            url: null,
          },
        },
        { accountId: ACCT, observedAt: at(1), sourceType: "checkout.session.expired" },
      ),
    ]);
    expect((await membershipByToken(h, started.token)).status).toBe("expired");
    expect(await getPublicMembership("redbud", started.token)).toMatchObject({ statusLabel: "Checkout expired" });
  });
});

describe("invoices and the ledger", () => {
  it("invoice before payment ends with one linked ledger row", async () => {
    const { m, subscriptionId } = await activeMember();
    await applyPaymentEvents([
      event(
        { kind: "invoice", invoice: invoice({ invoiceId: "in_a", subscriptionId, paymentIntentId: "pi_a" }) },
        { accountId: ACCT, observedAt: at(1) },
      ),
      event({ kind: "payment", payment: payment({ paymentIntentId: "pi_a", invoiceId: "in_a" }) }, { accountId: ACCT, observedAt: at(2) }),
    ]);
    const rows = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.stripePaymentIntentId, "pi_a"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "membership",
      membershipId: m.id,
      customerId: m.customerId,
      stripeInvoiceId: "in_a",
      description: "Adult league monthly · renewal",
      status: "succeeded",
      applicationFeeCents: 90,
      stripeFeeCents: 161,
      netCents: 4249,
    });
    expect(rows[0].stripeChargeId).toBe("ch_test_1");
  });

  it("payment before invoice ends with one linked ledger row", async () => {
    const { m, subscriptionId } = await activeMember();
    await applyPaymentEvents([
      event({ kind: "payment", payment: payment({ paymentIntentId: "pi_b", invoiceId: "in_b" }) }, { accountId: ACCT, observedAt: at(1) }),
      event(
        { kind: "invoice", invoice: invoice({ invoiceId: "in_b", subscriptionId, paymentIntentId: "pi_b" }) },
        { accountId: ACCT, observedAt: at(2) },
      ),
    ]);
    const rows = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.stripePaymentIntentId, "pi_b"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "membership",
      membershipId: m.id,
      customerId: m.customerId,
      stripeInvoiceId: "in_b",
      description: "Adult league monthly · renewal",
      status: "succeeded",
      amountCapturedCents: 4500,
      applicationFeeCents: 90,
    });
  });

  it("never links another facility's payment", async () => {
    const { m, subscriptionId } = await activeMember();
    await h.db.insert(paymentTransactions).values({
      tenantId: seeded.cedar.tenantId,
      kind: "booking",
      status: "succeeded",
      currency: "usd",
      amountCents: 1000,
      stripePaymentIntentId: "pi_cedar",
      description: "Cedar booking",
    });
    await applyPaymentEvents([
      event(
        { kind: "invoice", invoice: invoice({ invoiceId: "in_c", subscriptionId, paymentIntentId: "pi_cedar" }) },
        { accountId: ACCT, observedAt: at(1) },
      ),
    ]);
    const [row] = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.stripePaymentIntentId, "pi_cedar"));
    expect(row).toMatchObject({ tenantId: seeded.cedar.tenantId, kind: "booking", membershipId: null, description: "Cedar booking" });
    expect((await ledgerFor(h, seeded.redbud.tenantId, m.id)).some((l) => l.stripePaymentIntentId === "pi_cedar")).toBe(false);
  });

  it("a failed attempt records the reason in words; a paid invoice clears it; a late failure doesn't undo a payment", async () => {
    const { token, subscriptionId } = await activeMember();
    await applyPaymentEvents([
      event(
        {
          kind: "invoice",
          invoice: invoice({
            invoiceId: "in_f",
            subscriptionId,
            paymentIntentId: "pi_f",
            status: "open",
            amountPaidCents: 0,
            lastPaymentError: "Your card has insufficient funds.",
          }),
        },
        { accountId: ACCT, observedAt: at(1) },
      ),
    ]);
    expect((await membershipByToken(h, token)).lastPaymentError).toBe("Card declined: not enough funds");
    const [failedRow] = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.stripePaymentIntentId, "pi_f"));
    expect(failedRow.status).toBe("failed");

    await applyPaymentEvents([
      event({ kind: "payment", payment: payment({ paymentIntentId: "pi_f", invoiceId: "in_f" }) }, { accountId: ACCT, observedAt: at(2) }),
      event(
        { kind: "invoice", invoice: invoice({ invoiceId: "in_f", subscriptionId, paymentIntentId: "pi_f", attemptCount: 2 }) },
        { accountId: ACCT, observedAt: at(3) },
      ),
    ]);
    expect((await membershipByToken(h, token)).lastPaymentError).toBeNull();
    // The first failure delivered again, late: the ledger already shows the payment succeeded.
    await applyPaymentEvents([
      event(
        {
          kind: "invoice",
          invoice: invoice({ invoiceId: "in_f", subscriptionId, paymentIntentId: "pi_f", status: "open", amountPaidCents: 0, lastPaymentError: "card_declined" }),
        },
        { accountId: ACCT, observedAt: at(1) },
      ),
    ]);
    expect((await membershipByToken(h, token)).lastPaymentError).toBeNull();
  });

  it("words for common decline reasons", () => {
    expect(paymentErrorWords("Your card was declined.")).toBe("Card declined");
    expect(paymentErrorWords("expired_card")).toBe("Card expired");
    expect(paymentErrorWords("authentication_required")).toBe("The bank asked the member to confirm the payment");
    expect(paymentErrorWords(null)).toBe("Payment failed");
  });
});
