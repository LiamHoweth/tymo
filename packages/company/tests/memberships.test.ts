import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { and, eq } from "drizzle-orm";
import { auditLog, membershipPlans, memberships, tenants } from "@tymo/db/schema";
import { env } from "@tymo/shared/env";
import { setPaymentProviderForTests } from "@tymo/platform/payments";
import { fakePaymentProvider } from "@tymo/platform/payments/fake";
import { fakeCompleteCheckout } from "@tymo/platform/payments/fake-billing";
import { fakeState } from "@tymo/platform/payments/fake-state";
import { applicationFeeCents, estimatedStripeFeeCents, resolveFeeBps } from "@tymo/platform/payments/fees";
import {
  archivePlan,
  cancelMembership,
  completeFakeCheckout,
  createMembershipPortalUrl,
  createPlan,
  getFakeCheckout,
  getMembership,
  getPublicMembership,
  listMemberships,
  listPlans,
  listPublicPlans,
  resumeMembership,
  simulateMembershipRenewal,
  startMembershipCheckout,
  sweepMemberships,
  updatePlan,
} from "@tymo/company/memberships";
import { seed } from "@tymo/company/seed";
import { seedMemberships } from "@tymo/company/seed-memberships";
import { ownerCtx, staffCtx } from "./helpers/booking";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";
import {
  ADULT_PLAN,
  CARDS,
  clientKey,
  join,
  ledgerFor,
  makePlan,
  MEMBER,
  membershipByToken,
  startJoin,
} from "./helpers/memberships";

// Tue Dec 1 2026, 9:00 AM Central.
const NOW = new Date("2026-12-01T15:00:00Z");
const FEE_BPS = resolveFeeBps(null, env.tymoFeeBps);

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
  setPaymentProviderForTests(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await teardownTestDb(h);
});

async function planRow(id: string) {
  const [p] = await h.db.select().from(membershipPlans).where(eq(membershipPlans.id, id));
  return p;
}

describe("plans", () => {
  it("owner creates, lists, edits and archives plans; currency comes from the facility", async () => {
    const t = seeded.redbud;
    const created = await createPlan(ownerCtx(t), { ...ADULT_PLAN, description: "  Weeknight league play.  " });
    expect(created).toMatchObject({ ok: true });
    const planId = created.planId!;

    const plans = await listPlans(ownerCtx(t));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      id: planId,
      name: "Adult league monthly",
      description: "Weeknight league play.",
      priceCents: 4500,
      currency: "usd",
      priceLabel: "$45/month",
      active: true,
      memberCount: 0,
    });
    // Staff can see plans (front desk) but not change them.
    expect(await listPlans(staffCtx(t))).toHaveLength(1);

    const quarterly = await createPlan(ownerCtx(t), { name: "Quarterly", priceCents: 12050, interval: "month", intervalCount: 3 });
    expect(quarterly.ok).toBe(true);
    expect((await listPlans(ownerCtx(t))).find((p) => p.id === quarterly.planId)?.priceLabel).toBe("$120.50 every 3 months");

    expect(await updatePlan(ownerCtx(t), planId, { name: "Adult league" })).toMatchObject({ ok: true });
    expect((await planRow(planId)).name).toBe("Adult league");

    expect(await archivePlan(ownerCtx(t), planId)).toMatchObject({ ok: true });
    const archived = await planRow(planId);
    expect(archived.active).toBe(false);
    expect(archived.archivedAt).not.toBeNull();
    const pub = await listPublicPlans(t.slug);
    expect(pub?.facility.name).toBe("Redbud Soccer Complex");
    expect(pub?.plans.map((p) => p.id)).toEqual([quarterly.planId]);

    const actions = (await h.db.select().from(auditLog).where(eq(auditLog.targetId, planId))).map((a) => a.action).sort();
    expect(actions).toEqual(["plan.archive", "plan.create", "plan.update"]);
  });

  it("validates plan input", async () => {
    const ctx = ownerCtx(seeded.redbud);
    const bad = [
      { ...ADULT_PLAN, name: "  " },
      { ...ADULT_PLAN, name: "x".repeat(81) },
      { ...ADULT_PLAN, description: "x".repeat(301) },
      { ...ADULT_PLAN, priceCents: 49 },
      { ...ADULT_PLAN, priceCents: 45.5 },
      { ...ADULT_PLAN, priceCents: 10_000_001 },
      { ...ADULT_PLAN, interval: "day" as "week" },
      { ...ADULT_PLAN, intervalCount: 0 },
      { ...ADULT_PLAN, intervalCount: 13 },
    ];
    for (const input of bad) {
      const res = await createPlan(ctx, input);
      expect(res, JSON.stringify(input)).toMatchObject({ ok: false, error: "invalid" });
    }
    expect(await listPlans(ctx)).toHaveLength(0);
    expect(await createPlan(ctx, { ...ADULT_PLAN, priceCents: 50 })).toMatchObject({ ok: true });
    expect(await createPlan(ctx, { ...ADULT_PLAN, priceCents: 10_000_000, interval: "year", intervalCount: 12 })).toMatchObject({ ok: true });
  });

  it("staff can't create, edit or archive plans", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    expect(await createPlan(staffCtx(t), ADULT_PLAN)).toMatchObject({ ok: false, error: "forbidden" });
    expect(await updatePlan(staffCtx(t), planId, { priceCents: 100 })).toMatchObject({ ok: false, error: "forbidden" });
    expect(await archivePlan(staffCtx(t), planId)).toMatchObject({ ok: false, error: "forbidden" });
    expect((await planRow(planId)).priceCents).toBe(4500);
  });

  it("creates the Stripe price lazily and replaces it when the price changes", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    expect((await planRow(planId)).stripePriceId).toBeNull();

    const first = await startJoin(t, planId);
    const withPrice = await planRow(planId);
    expect(withPrice.stripePriceId).toMatch(/^price_fake_/);
    expect(withPrice.stripeProductId).toMatch(/^prod_fake_/);
    expect(fakeState.prices.get(withPrice.stripePriceId!)).toMatchObject({ unitAmountCents: 4500, interval: "month", active: true });

    expect(await updatePlan(ownerCtx(t), planId, { priceCents: 5500 })).toMatchObject({ ok: true });
    const changed = await planRow(planId);
    expect(changed.stripePriceId).toBeNull();
    expect(changed.stripeProductId).toBe(withPrice.stripeProductId);
    expect(fakeState.prices.get(withPrice.stripePriceId!)?.active).toBe(false);

    await startJoin(t, planId, { email: "second@example.com" });
    const repriced = await planRow(planId);
    expect(repriced.stripePriceId).not.toBe(withPrice.stripePriceId);
    expect(fakeState.prices.get(repriced.stripePriceId!)).toMatchObject({ unitAmountCents: 5500, productId: withPrice.stripeProductId });

    // The first member keeps the price they signed up at.
    expect((await membershipByToken(h, first.token)).priceCents).toBe(4500);
  });
});

describe("checkout", () => {
  it("creates a pending membership and a hosted checkout on the facility's account", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const res = await startMembershipCheckout(t.slug, { planId, ...MEMBER, acceptTerms: true }, { clientKey: clientKey() });
    if (!res.ok) throw new Error(res.message);
    expect(res.url).toMatch(new RegExp(`^${env.companyWebUrl}/pay/fake/cs_fake_`));

    const m = await membershipByToken(h, res.membershipToken);
    expect(m).toMatchObject({ tenantId: t.tenantId, planId, status: "pending", priceCents: 4500, currency: "usd", interval: "month" });
    const sessionId = res.url.split("/pay/fake/")[1];
    expect(m.stripeCheckoutSessionId).toBe(sessionId);

    const session = fakeState.sessions.get(sessionId)!;
    expect(session.accountId).toBe("acct_fake_redbud");
    expect(session.clientReferenceId).toBe(m.id);
    expect(session.metadata).toEqual({ tenant_id: t.tenantId, membership_id: m.id, plan_id: planId });
    expect(session.applicationFeePercent).toBe(FEE_BPS / 100);
    expect(session.successUrl).toBe(`${env.companyWebUrl}/book/redbud/memberships/m/${res.membershipToken}?session_id=${sessionId}`);
    expect(session.cancelUrl).toBe(`${env.companyWebUrl}/book/redbud/memberships?canceled=1`);

    expect(await getFakeCheckout(sessionId)).toEqual({
      sessionId,
      facilityName: "Redbud Soccer Complex",
      planName: "Adult league monthly",
      priceLabel: "$45/month",
      email: MEMBER.email,
      cancelUrl: `${env.companyWebUrl}/book/redbud/memberships?canceled=1`,
    });
    const view = await getPublicMembership(t.slug, res.membershipToken);
    expect(view).toMatchObject({ status: "pending", statusLabel: "Confirming payment", confirming: true, canManageBilling: false });
  });

  it("returns field errors and refuses archived plans and duplicate members", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const bad = await startMembershipCheckout(
      t.slug,
      { planId, name: " ", email: "nope", phone: "555-01", acceptTerms: false },
      { clientKey: clientKey() },
    );
    expect(bad).toMatchObject({ ok: false, error: "invalid" });
    if (!bad.ok) expect(Object.keys(bad.fieldErrors ?? {}).sort()).toEqual(["acceptTerms", "email", "name", "phone"]);
    expect(await startMembershipCheckout("nope", { planId, ...MEMBER, acceptTerms: true }, { clientKey: clientKey() })).toMatchObject({
      ok: false,
      error: "not_found",
    });

    await join(t, planId);
    const again = await startMembershipCheckout(t.slug, { planId, ...MEMBER, acceptTerms: true }, { clientKey: clientKey() });
    expect(again).toMatchObject({ ok: false, error: "invalid" });

    await archivePlan(ownerCtx(t), planId);
    const archived = await startMembershipCheckout(t.slug, { planId, ...MEMBER, email: "new@example.com", acceptTerms: true }, { clientKey: clientKey() });
    expect(archived).toMatchObject({ ok: false, error: "not_found" });
  });

  it("refuses checkout when the facility can't take payments in Stripe mode", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    await h.db.update(tenants).set({ stripeChargesEnabled: false }).where(eq(tenants.id, t.tenantId));
    setPaymentProviderForTests({ ...fakePaymentProvider, mode: "stripe" });
    const res = await startMembershipCheckout(t.slug, { planId, ...MEMBER, acceptTerms: true }, { clientKey: clientKey() });
    expect(res).toEqual({ ok: false, error: "not_available", message: "Memberships aren't open online yet." });
    expect(await h.db.select().from(memberships)).toHaveLength(0);
    expect(await getFakeCheckout("cs_fake_anything")).toBeNull();
    expect(await completeFakeCheckout("cs_fake_anything", { cardNumber: CARDS.good })).toMatchObject({ ok: false });
  });

  it("a provider error gives a friendly message and closes the unopened membership", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    setPaymentProviderForTests({
      ...fakePaymentProvider,
      mode: "stripe",
      createSubscriptionCheckout: async () => {
        throw new Error("raw provider failure sk_test_secret_detail");
      },
    });
    const res = await startMembershipCheckout(t.slug, { planId, ...MEMBER, acceptTerms: true }, { clientKey: clientKey() });
    expect(res).toEqual({ ok: false, error: "payment_error", message: "We couldn't start checkout. Please try again in a moment." });
    const [m] = await h.db.select().from(memberships);
    expect(m.status).toBe("expired");
    expect(errors).toHaveBeenCalled();
  });

  it("Stripe mode: the billing portal uses the facility's stored configuration", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const { token } = await join(t, planId);
    const m = await membershipByToken(h, token);
    const ensure = vi.fn(async (args: { existingId: string | null }) => ({ configurationId: args.existingId ?? "bpc_test_1" }));
    const session = vi.fn(async () => ({ url: "https://billing.stripe.com/p/session/test_1" }));
    setPaymentProviderForTests({ ...fakePaymentProvider, mode: "stripe", ensurePortalConfiguration: ensure, createPortalSession: session });

    expect(await createMembershipPortalUrl(t.slug, token)).toEqual({ ok: true, url: "https://billing.stripe.com/p/session/test_1" });
    const [tenant] = await h.db.select().from(tenants).where(eq(tenants.id, t.tenantId));
    expect(tenant.stripePortalConfigurationId).toBe("bpc_test_1");
    expect(session).toHaveBeenCalledWith({
      stripeAccountId: "acct_fake_redbud",
      customerId: m.stripeCustomerId,
      returnUrl: `${env.companyWebUrl}/book/redbud/memberships/m/${token}`,
      configurationId: "bpc_test_1",
    });
    await createMembershipPortalUrl(t.slug, token);
    expect(ensure.mock.calls[1][0].existingId).toBe("bpc_test_1");
  });

  it("rate limits checkout starts per client", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const results = [];
    for (let i = 0; i < 6; i++) {
      results.push(
        await startMembershipCheckout(t.slug, { planId, ...MEMBER, email: `r${i}@example.com`, acceptTerms: true }, { clientKey: "ip:203.0.113.9" }),
      );
    }
    expect(results.slice(0, 5).every((r) => r.ok)).toBe(true);
    expect(results[5]).toMatchObject({ ok: false, error: "rate_limited" });
  });
});

describe("fake hosted checkout", () => {
  it("a good card makes an active membership with a period and a ledger row carrying Tymo's fee", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const started = await startJoin(t, planId);
    const paid = await completeFakeCheckout(started.sessionId, { cardNumber: CARDS.good });
    expect(paid).toEqual({
      ok: true,
      redirectUrl: `${env.companyWebUrl}/book/redbud/memberships/m/${started.token}?session_id=${started.sessionId}`,
    });

    const m = await membershipByToken(h, started.token);
    expect(m.status).toBe("active");
    expect(m.stripeSubscriptionId).toMatch(/^sub_fake_/);
    expect(m.stripeCustomerId).toMatch(/^cus_fake_/);
    expect(m.currentPeriodStart?.toISOString()).toBe(NOW.toISOString());
    expect(m.currentPeriodEnd?.toISOString()).toBe("2027-01-01T15:00:00.000Z");
    expect(m.stripeSyncedAt).not.toBeNull();

    const ledger = await ledgerFor(h, t.tenantId, m.id);
    expect(ledger).toHaveLength(1);
    const fee = applicationFeeCents(4500, FEE_BPS);
    expect(ledger[0]).toMatchObject({
      kind: "membership",
      membershipId: m.id,
      customerId: m.customerId,
      status: "succeeded",
      currency: "usd",
      amountCents: 4500,
      amountCapturedCents: 4500,
      applicationFeeCents: fee,
      stripeFeeCents: estimatedStripeFeeCents(4500),
      netCents: 4500 - fee - estimatedStripeFeeCents(4500),
      description: "Adult league monthly · first payment",
      cardBrand: "visa",
      cardLast4: "4242",
    });
    expect(ledger[0].stripeInvoiceId).toMatch(/^in_fake_/);

    const view = await getPublicMembership(t.slug, started.token, { checkoutSessionId: started.sessionId });
    expect(view).toMatchObject({
      status: "active",
      statusLabel: "Active",
      statusTone: "good",
      headline: "You're a member.",
      detail: "Renews Jan 1 for $45.00.",
      renewsLocal: "Jan 1",
      confirming: false,
      canManageBilling: true,
      needsPaymentUpdate: false,
      memberName: MEMBER.name,
    });
    expect((await listPlans(ownerCtx(t)))[0].memberCount).toBe(1);

    // Paying twice changes nothing.
    expect(await completeFakeCheckout(started.sessionId, { cardNumber: CARDS.good })).toMatchObject({ ok: true });
    expect(await ledgerFor(h, t.tenantId, m.id)).toHaveLength(1);
  });

  it("a declined card keeps the membership unpaid with a message", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const started = await startJoin(t, planId);
    expect(await completeFakeCheckout(started.sessionId, { cardNumber: CARDS.declined })).toEqual({
      ok: false,
      message: "Your card was declined.",
    });
    const m = await membershipByToken(h, started.token);
    expect(m.status).toBe("pending");
    expect(await ledgerFor(h, t.tenantId, m.id)).toHaveLength(0);
    // Another card still works.
    expect(await completeFakeCheckout(started.sessionId, { cardNumber: CARDS.good })).toMatchObject({ ok: true });
    expect((await membershipByToken(h, started.token)).status).toBe("active");
  });

  it("an authentication card needs action first, then completes when authenticated", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const started = await startJoin(t, planId);
    const challenge = await completeFakeCheckout(started.sessionId, { cardNumber: CARDS.auth });
    expect(challenge).toMatchObject({ ok: false, needsAction: true });
    expect((await membershipByToken(h, started.token)).status).toBe("pending");
    expect(await completeFakeCheckout(started.sessionId, { cardNumber: CARDS.auth, authenticated: true })).toMatchObject({ ok: true });
    const m = await membershipByToken(h, started.token);
    expect(m.status).toBe("active");
    expect((await ledgerFor(h, t.tenantId, m.id))[0].cardLast4).toBe("3184");
  });

  it("returning with a session that isn't complete stays Confirming payment", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const started = await startJoin(t, planId);
    const view = await getPublicMembership(t.slug, started.token, { checkoutSessionId: started.sessionId });
    expect(view).toMatchObject({ status: "pending", statusLabel: "Confirming payment", confirming: true });
    expect(await getPublicMembership(t.slug, "x".repeat(43))).toBeNull();
    expect(await getPublicMembership("cedar", started.token)).toBeNull();
  });

  it("returning from a completed checkout confirms it server-side before any webhook", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const started = await startJoin(t, planId);
    // The provider completes the session, but no event reaches Tymo.
    const result = fakeCompleteCheckout(started.sessionId, { cardNumber: CARDS.good });
    expect(result.ok).toBe(true);
    expect((await membershipByToken(h, started.token)).status).toBe("pending");

    // A different session id is never trusted.
    const other = await getPublicMembership(t.slug, started.token, { checkoutSessionId: "cs_fake_someone_else" });
    expect(other?.status).toBe("pending");

    const view = await getPublicMembership(t.slug, started.token, { checkoutSessionId: started.sessionId });
    expect(view).toMatchObject({ status: "active", statusLabel: "Active", confirming: false });
    const m = await membershipByToken(h, started.token);
    expect(m.currentPeriodEnd?.toISOString()).toBe("2027-01-01T15:00:00.000Z");
  });

  it("billing portal: demo link in fake mode, refused before checkout finishes", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const pending = await startJoin(t, planId, { email: "pending@example.com" });
    expect(await createMembershipPortalUrl(t.slug, pending.token)).toMatchObject({ ok: false });
    const paid = await join(t, planId);
    expect(await createMembershipPortalUrl(t.slug, paid.token)).toEqual({
      ok: true,
      url: `${env.companyWebUrl}/book/redbud/memberships/m/${paid.token}?portal=demo`,
    });
  });
});

describe("renewals and cancellation", () => {
  it("a paid renewal adds a ledger row and advances the period", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const { token } = await join(t, planId);
    const m = await membershipByToken(h, token);
    expect(await simulateMembershipRenewal(ownerCtx(t), m.id, "paid")).toMatchObject({ ok: true, message: "Renewal paid. Next renewal Feb 1." });
    const after = await membershipByToken(h, token);
    expect(after.status).toBe("active");
    expect(after.currentPeriodStart?.toISOString()).toBe("2027-01-01T15:00:00.000Z");
    expect(after.currentPeriodEnd?.toISOString()).toBe("2027-02-01T15:00:00.000Z");
    const ledger = await ledgerFor(h, t.tenantId, m.id);
    expect(ledger).toHaveLength(2);
    expect(ledger.map((l) => l.description).sort()).toEqual(["Adult league monthly · first payment", "Adult league monthly · renewal"]);
    expect(ledger.every((l) => l.status === "succeeded" && l.applicationFeeCents === applicationFeeCents(4500, FEE_BPS))).toBe(true);
  });

  it("a failed renewal makes the membership past due with the reason, and a paid retry recovers it", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const { token } = await join(t, planId);
    const m = await membershipByToken(h, token);
    expect(await simulateMembershipRenewal(ownerCtx(t), m.id, "failed")).toMatchObject({ ok: true });
    const failed = await membershipByToken(h, token);
    expect(failed.status).toBe("past_due");
    expect(failed.lastPaymentError).toBe("Card declined");
    expect(failed.currentPeriodEnd?.toISOString()).toBe("2027-02-01T15:00:00.000Z");
    const view = await getPublicMembership(t.slug, token);
    expect(view).toMatchObject({ statusLabel: "Payment failed", statusTone: "bad", needsPaymentUpdate: true, canManageBilling: true });
    const ledger = await ledgerFor(h, t.tenantId, m.id);
    expect(ledger.map((l) => l.status).sort()).toEqual(["failed", "succeeded"]);

    const detail = await getMembership(staffCtx(t), m.id);
    expect(detail).toMatchObject({ statusLabel: "Payment failed", lastPaymentError: "Card declined", canManage: false, canSimulate: false });
    expect(detail?.payments.map((p) => p.statusLabel).sort()).toEqual(["Failed", "Paid"]);
    expect(detail?.history.some((e) => e.text === "Payment failed: Card declined")).toBe(true);

    // Stripe retries the same invoice and PaymentIntent; the period doesn't move again.
    expect(await simulateMembershipRenewal(ownerCtx(t), m.id, "paid")).toMatchObject({ ok: true });
    const recovered = await membershipByToken(h, token);
    expect(recovered.status).toBe("active");
    expect(recovered.lastPaymentError).toBeNull();
    expect(recovered.currentPeriodEnd?.toISOString()).toBe("2027-02-01T15:00:00.000Z");
    const after = await ledgerFor(h, t.tenantId, m.id);
    expect(after).toHaveLength(2);
    expect(after.every((l) => l.status === "succeeded")).toBe(true);
  });

  it("the 0341 card pays now but its renewals fail", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const { token } = await join(t, planId, CARDS.renewalsFail);
    const m = await membershipByToken(h, token);
    expect(m.status).toBe("active");
    await simulateMembershipRenewal(ownerCtx(t), m.id, "paid");
    expect((await membershipByToken(h, token)).status).toBe("past_due");
  });

  it("owner cancels at period end and resumes; staff can't", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const { token } = await join(t, planId);
    const m = await membershipByToken(h, token);

    expect(await cancelMembership(staffCtx(t), m.id, { when: "period_end" })).toMatchObject({ ok: false, error: "forbidden" });
    expect(await cancelMembership(staffCtx(t), m.id, { when: "now" })).toMatchObject({ ok: false, error: "forbidden" });
    expect(await simulateMembershipRenewal(staffCtx(t), m.id, "paid")).toMatchObject({ ok: false, error: "forbidden" });

    expect(await cancelMembership(ownerCtx(t), m.id, { when: "period_end" })).toMatchObject({
      ok: true,
      message: "Membership ends Jan 1. There are no more charges.",
    });
    const cancelling = await membershipByToken(h, token);
    expect(cancelling).toMatchObject({ status: "active", cancelAtPeriodEnd: true });
    expect(cancelling.canceledAt).not.toBeNull();
    expect(await getPublicMembership(t.slug, token)).toMatchObject({
      statusLabel: "Cancels Jan 1",
      endsLocal: "Jan 1",
      renewsLocal: null,
      cancelAtPeriodEnd: true,
    });
    // Twice is fine.
    expect(await cancelMembership(ownerCtx(t), m.id, { when: "period_end" })).toMatchObject({ ok: true });
    expect(await resumeMembership(staffCtx(t), m.id)).toMatchObject({ ok: false, error: "forbidden" });

    expect(await resumeMembership(ownerCtx(t), m.id)).toMatchObject({ ok: true, message: "Membership renews Jan 1." });
    const resumed = await membershipByToken(h, token);
    expect(resumed).toMatchObject({ status: "active", cancelAtPeriodEnd: false, canceledAt: null });

    const detail = await getMembership(ownerCtx(t), m.id);
    expect(detail).toMatchObject({ canManage: true, canSimulate: true, statusLabel: "Active" });
    const texts = detail!.history.map((e) => e.text);
    expect(texts).toContain("Set to cancel at the end of the period by Dana Reyes");
    expect(texts).toContain("Cancellation undone by Dana Reyes");
  });

  it("owner cancels now", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const { token } = await join(t, planId);
    const m = await membershipByToken(h, token);
    expect(await cancelMembership(ownerCtx(t), m.id, { when: "now" })).toMatchObject({ ok: true });
    const ended = await membershipByToken(h, token);
    expect(ended).toMatchObject({ status: "canceled", cancelAtPeriodEnd: false });
    expect(ended.endedAt).not.toBeNull();
    expect(await getPublicMembership(t.slug, token)).toMatchObject({ statusLabel: "Cancelled", endsLocal: "Dec 1" });
    expect(await resumeMembership(ownerCtx(t), m.id)).toMatchObject({ ok: false, error: "conflict" });
    expect(await simulateMembershipRenewal(ownerCtx(t), m.id, "paid")).toMatchObject({ ok: false, error: "conflict" });
    const page = await listMemberships(ownerCtx(t), { status: "canceled" });
    expect(page.items.map((i) => i.id)).toEqual([m.id]);
    expect(page.counts).toMatchObject({ canceled: 1, active: 0 });
  });

  it("another facility's staff can't see or change a membership", async () => {
    const planId = await makePlan(seeded.redbud);
    const { token } = await join(seeded.redbud, planId);
    const m = await membershipByToken(h, token);
    const cedarOwner = ownerCtx(seeded.cedar);
    expect(await getMembership(cedarOwner, m.id)).toBeNull();
    expect(await cancelMembership(cedarOwner, m.id, { when: "now" })).toMatchObject({ ok: false, error: "not_found" });
    expect((await listMemberships(cedarOwner)).total).toBe(0);
  });
});

describe("staff list and sweep", () => {
  it("searches, filters by status group and counts", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const a = await join(t, planId, CARDS.good, { name: "Avery Stone", email: "avery.stone@example.com" });
    const b = await join(t, planId, CARDS.good, { name: "Blake Rivers", email: "blake.rivers@example.com" });
    await startJoin(t, planId, { name: "Casey Moss", email: "casey.moss@example.com" });
    const bm = await membershipByToken(h, b.token);
    await simulateMembershipRenewal(ownerCtx(t), bm.id, "failed");

    const all = await listMemberships(staffCtx(t));
    expect(all.total).toBe(3);
    expect(all.counts).toEqual({ active: 1, past_due: 1, canceled: 0, pending: 1 });
    const byName = Object.fromEntries(all.items.map((i) => [i.memberName, i]));
    expect(byName["Avery Stone"]).toMatchObject({ statusLabel: "Active", statusTone: "good", renewsLocal: "Jan 1", priceLabel: "$45/month" });
    expect(byName["Blake Rivers"]).toMatchObject({ statusLabel: "Payment failed", statusTone: "bad" });
    expect(byName["Casey Moss"]).toMatchObject({ statusLabel: "Waiting for payment", status: "pending" });

    expect((await listMemberships(staffCtx(t), { status: "past_due" })).items.map((i) => i.memberName)).toEqual(["Blake Rivers"]);
    const search = await listMemberships(staffCtx(t), { q: "AVERY.stone" });
    expect(search.items.map((i) => i.id)).toEqual([(await membershipByToken(h, a.token)).id]);
    expect(search.counts.active).toBe(1);
    expect((await listMemberships(staffCtx(t), { q: "%" })).total).toBe(0);
    expect((await listMemberships(staffCtx(t), { pageSize: 2, page: 2 })).items).toHaveLength(1);
  });

  it("sweep expires checkouts left pending for over 24 hours", async () => {
    const t = seeded.redbud;
    const planId = await makePlan(t);
    const stale = await startJoin(t, planId, { email: "stale@example.com" });
    vi.setSystemTime(new Date(NOW.getTime() + 20 * 3600_000));
    const fresh = await startJoin(t, planId, { email: "fresh@example.com" });
    const paid = await join(t, planId, CARDS.good, { email: "paid@example.com" });

    const report = await sweepMemberships(t.tenantId, new Date(NOW.getTime() + 25 * 3600_000));
    expect(report).toEqual({ expired: 1 });
    expect((await membershipByToken(h, stale.token)).status).toBe("expired");
    expect((await membershipByToken(h, fresh.token)).status).toBe("pending");
    expect((await membershipByToken(h, paid.token)).status).toBe("active");
    expect(await getPublicMembership(t.slug, stale.token)).toMatchObject({ statusLabel: "Checkout expired", confirming: false });
    expect(await getFakeCheckout(stale.sessionId)).toBeNull();
    expect(await completeFakeCheckout(stale.sessionId, { cardNumber: CARDS.good })).toMatchObject({ ok: false });
    // Never throws, even for a tenant that doesn't exist.
    expect(await sweepMemberships("00000000-0000-4000-8000-000000000000", NOW)).toEqual({ expired: 0 });
  });
});

describe("demo seed", () => {
  it("the full demo seed includes members and can run twice", async () => {
    await seed(h.db, { now: NOW });
    const again = await seed(h.db, { now: NOW });
    const page = await listMemberships(ownerCtx(again.redbud));
    expect(page.counts).toEqual({ active: 3, past_due: 1, canceled: 1, pending: 1 });
    expect((await listMemberships(ownerCtx(again.cedar))).total).toBe(0);
  });

  it("seeds plans, members across statuses and their ledger rows; demo actions work on them", async () => {
    const t = seeded.cedar;
    await seedMemberships(h.db, { tenantId: t.tenantId, now: NOW, stripeAccountId: "acct_fake_cedar" });
    expect((await listPlans(ownerCtx(t))).map((p) => [p.name, p.priceLabel, p.memberCount])).toEqual([
      ["Adult league monthly", "$45/month", 2],
      ["Youth training monthly", "$35/month", 1],
      ["Annual open-field pass", "$390/year", 1],
    ]);
    const page = await listMemberships(ownerCtx(t));
    expect(page.counts).toEqual({ active: 3, past_due: 1, canceled: 1, pending: 1 });
    const byName = Object.fromEntries(page.items.map((i) => [i.memberName, i]));
    expect(byName["Alex Kim"].statusLabel).toMatch(/^Cancels /);

    const chris = await getMembership(ownerCtx(t), byName["Chris Walker"].id);
    expect(chris).toMatchObject({ lastPaymentError: "Card declined", statusLabel: "Payment failed" });
    expect(chris!.payments).toHaveLength(3);
    const jamie = await getMembership(ownerCtx(t), byName["Jamie Ortiz"].id);
    expect(jamie!.payments.map((p) => p.statusLabel)).toEqual(["Paid", "Paid", "Paid"]);

    // Seeded subscriptions are unknown to the fake; renewals and cancel/resume still work.
    expect(await simulateMembershipRenewal(ownerCtx(t), jamie!.id, "paid")).toMatchObject({ ok: true });
    expect((await getMembership(ownerCtx(t), jamie!.id))!.payments).toHaveLength(4);
    expect(await resumeMembership(ownerCtx(t), byName["Alex Kim"].id)).toMatchObject({ ok: true });
    const alex = await h.db.select().from(memberships).where(and(eq(memberships.id, byName["Alex Kim"].id)));
    expect(alex[0].cancelAtPeriodEnd).toBe(false);
    expect(alex[0].currentPeriodEnd).not.toBeNull();
    expect(await simulateMembershipRenewal(ownerCtx(t), chris!.id, "paid")).toMatchObject({ ok: true });
    expect((await getMembership(ownerCtx(t), chris!.id))!.status).toBe("active");
  });
});
