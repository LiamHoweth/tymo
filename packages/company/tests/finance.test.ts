import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { and, eq } from "drizzle-orm";
import { auditLog, customers, membershipPlans, memberships, paymentDisputes, paymentRefunds, paymentTransactions, payouts, tenants } from "@tymo/db/schema";
import { PermissionError } from "@tymo/platform/auth/permissions";
import { setPaymentProviderForTests } from "@tymo/platform/payments";
import { fakePaymentProvider } from "@tymo/platform/payments/fake";
import { fakeState } from "@tymo/platform/payments/fake-state";
import { applicationFeeRefundCents, estimatedStripeFeeCents } from "@tymo/platform/payments/fees";
import {
  BOOKING_REFUND_NOTE,
  csvCell,
  exportTransactionsCsv,
  getConnectStatus,
  getFinanceSummary,
  getTransaction,
  listDisputes,
  listPayouts,
  listTransactions,
  refundTransaction,
  resolvePeriod,
  syncWithStripe,
} from "@tymo/company/finance";
import { ownerCtx, requestBooking, staffCtx } from "./helpers/booking";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";
import { stubStripeProvider } from "./helpers/payments";

// Tue Dec 15 2026, 12:00 PM Central.
const NOW = new Date("2026-12-15T18:00:00Z");
const ZONE = "America/Chicago";

let h: DbHandle;
let seeded: SeedResult;
let ids: Record<string, string>;

beforeAll(async () => {
  h = await setupTestDb();
});
beforeEach(async () => {
  vi.setSystemTime(NOW);
  seeded = await resetAndSeed(h, { now: NOW });
  ids = await insertFixtures();
});
afterEach(() => {
  setPaymentProviderForTests(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await teardownTestDb(h);
});

const day = (d: string, time = "17:00:00") => new Date(`${d}T${time}Z`);

/**
 * Redbud ledger fixtures (December 2026 unless noted), plus one Cedar
 * payment for isolation. Numbers are chosen so the summary math is easy
 * to check by hand.
 */
async function insertFixtures(): Promise<Record<string, string>> {
  const r = seeded.redbud;
  const tenantId = r.tenantId;
  const [jordan, sam, morgan, evil] = await h.db
    .insert(customers)
    .values([
      { tenantId, name: "Jordan Avery", email: "jordan.avery@example.com", phone: "(405) 555-0118" },
      { tenantId, name: "Sam Patel", email: "sam.patel@example.com", phone: "(405) 555-0123" },
      { tenantId, name: "Morgan Lee", email: "morgan.lee@example.com", phone: "(405) 555-0131" },
      { tenantId, name: "=cmd|' /C calc'!A0", email: "evil@example.com", phone: "(405) 555-0199" },
    ])
    .returning({ id: customers.id });
  const [monthly, yearly] = await h.db
    .insert(membershipPlans)
    .values([
      { tenantId, name: "Adult monthly", priceCents: 4900, interval: "month" },
      { tenantId, name: "Family yearly", priceCents: 60_000, interval: "year" },
    ])
    .returning({ id: membershipPlans.id });
  const member = (n: number, over: Partial<typeof memberships.$inferInsert>) => ({
    tenantId,
    planId: monthly.id,
    customerId: morgan.id,
    publicToken: `member-token-${n}-${Math.random().toString(36).slice(2)}`,
    priceCents: 4900,
    interval: "month" as const,
    status: "active" as const,
    ...over,
  });
  const [m1, , m3] = await h.db
    .insert(memberships)
    .values([
      member(1, { currentPeriodEnd: day("2026-12-20") }),
      member(2, { planId: yearly.id, customerId: sam.id, priceCents: 60_000, interval: "year", status: "trialing", currentPeriodEnd: day("2026-12-27") }),
      member(3, { customerId: jordan.id, status: "past_due", currentPeriodEnd: day("2026-12-10") }),
      member(4, { customerId: evil.id, cancelAtPeriodEnd: true, currentPeriodEnd: day("2026-12-18") }),
      member(5, { customerId: sam.id, status: "canceled", currentPeriodEnd: day("2026-12-01") }),
    ])
    .returning({ id: memberships.id });

  const tx = async (pi: string, values: Partial<typeof paymentTransactions.$inferInsert>) => {
    const [row] = await h.db
      .insert(paymentTransactions)
      .values({ tenantId, kind: "booking", currency: "usd", amountCents: 0, stripePaymentIntentId: pi, ...values })
      .returning({ id: paymentTransactions.id });
    return row.id;
  };
  const out: Record<string, string> = {};
  out.t1 = await tx("pi_t1", { status: "succeeded", amountCents: 10_000, amountCapturedCents: 10_000, applicationFeeCents: 200, stripeFeeCents: 320, customerId: jordan.id, cardBrand: "visa", cardLast4: "4242", description: "N1 · Wed, Dec 2", occurredAt: day("2026-12-02") });
  out.t2 = await tx("pi_t2", { status: "succeeded", amountCents: 6000, amountCapturedCents: 6000, amountRefundedCents: 6000, applicationFeeCents: 120, applicationFeeRefundedCents: 120, customerId: sam.id, description: "S1 · Sat, Dec 5", occurredAt: day("2026-12-05") });
  out.t3 = await tx("pi_t3", { kind: "membership", membershipId: m1.id, status: "succeeded", amountCents: 4900, amountCapturedCents: 4900, amountRefundedCents: 1000, applicationFeeCents: 98, applicationFeeRefundedCents: 20, stripeFeeCents: 172, cardBrand: "mastercard", cardLast4: "1881", stripeInvoiceId: "in_t3", description: "Adult monthly · renewal", occurredAt: day("2026-12-08") });
  out.t5 = await tx("pi_t5", { kind: "membership", membershipId: m3.id, status: "failed", amountCents: 4900, failureMessage: "Card declined", description: "Adult monthly · renewal", occurredAt: day("2026-12-09") });
  out.t6 = await tx("pi_t6", { status: "canceled", amountCents: 3000, customerId: sam.id, description: "C1 · Thu, Dec 3", occurredAt: day("2026-12-03") });
  out.t7 = await tx("pi_t7", { status: "succeeded", amountCents: 5000, amountCapturedCents: 5000, applicationFeeCents: 100, stripeFeeCents: 175, customerId: jordan.id, description: "N2 · Fri, Nov 20", occurredAt: day("2026-11-20") });
  out.t8 = await tx("pi_t8", { status: "succeeded", currency: "eur", amountCents: 3000, amountCapturedCents: 3000, applicationFeeCents: 60, description: "Visitor booking", occurredAt: day("2026-12-06") });
  out.t9 = await tx("pi_t9", { status: "succeeded", amountCents: 7000, amountCapturedCents: 7000, applicationFeeCents: 140, stripeFeeCents: 233, disputeStatus: "needs_response", customerId: evil.id, description: 'Champ, "VIP" night', occurredAt: day("2026-12-11") });
  out.t10 = await tx("pi_t10", { kind: "membership", membershipId: m1.id, status: "succeeded", amountCents: 4900, amountCapturedCents: 4900, applicationFeeCents: 98, description: "Adult monthly · renewal", occurredAt: day("2026-12-14") });
  await h.db.insert(paymentRefunds).values([
    { tenantId, transactionId: out.t2, stripeRefundId: "re_t2", amountCents: 6000, currency: "usd", status: "succeeded", initiatedByUserId: r.staffId, occurredAt: day("2026-12-10") },
    { tenantId, transactionId: out.t3, stripeRefundId: "re_t3", amountCents: 1000, currency: "usd", status: "succeeded", initiatedByUserId: r.ownerId, reason: "Missed a week", occurredAt: day("2026-12-12") },
  ]);
  await h.db.insert(paymentDisputes).values({
    tenantId,
    transactionId: out.t9,
    stripeDisputeId: "dp_t9",
    amountCents: 7000,
    currency: "usd",
    reason: "fraudulent",
    status: "needs_response",
    evidenceDueBy: day("2026-12-22", "04:59:59"),
    occurredAt: day("2026-12-11", "20:00:00"),
  });
  await h.db.insert(payouts).values([
    { tenantId, stripePayoutId: "po_a", amountCents: 5000, currency: "usd", status: "in_transit", arrivalDate: day("2026-12-16"), occurredAt: day("2026-12-14") },
    { tenantId, stripePayoutId: "po_b", amountCents: 9000, currency: "usd", status: "paid", arrivalDate: day("2026-12-12"), occurredAt: day("2026-12-10") },
    { tenantId: seeded.cedar.tenantId, stripePayoutId: "po_cedar", amountCents: 1234, currency: "usd", status: "paid", occurredAt: day("2026-12-10") },
  ]);
  const [cedarTx] = await h.db
    .insert(paymentTransactions)
    .values({ tenantId: seeded.cedar.tenantId, kind: "membership", status: "succeeded", currency: "usd", amountCents: 4000, amountCapturedCents: 4000, stripePaymentIntentId: "pi_cedar", occurredAt: day("2026-12-03") })
    .returning({ id: paymentTransactions.id });
  out.cedar = cedarTx.id;

  // One live hold: a requested $60 booking (Sat Dec 19).
  const req = await requestBooking(r, "S3", "2026-12-19", "09:00", 60);
  out.heldBooking = req.bookingId;
  return out;
}

describe("summary", () => {
  it("adds up this month in the facility's time zone and currency", async () => {
    const s = await getFinanceSummary(ownerCtx(seeded.redbud));
    expect(s.mode).toBe("fake");
    expect(s.period).toEqual({ preset: "this_month", from: "2026-12-01", to: "2026-12-31", label: "December 2026" });
    expect(s.currency).toBe("usd");
    expect(s.otherCurrencies).toEqual(["eur"]);
    expect(s.grossCents).toBe(32_800);
    expect(s.paymentCount).toBe(5);
    expect(s.bookingGrossCents).toBe(23_000);
    expect(s.membershipGrossCents).toBe(9800);
    expect(s.refundedCents).toBe(7000);
    expect(s.processingFeeCents).toBe(320 + estimatedStripeFeeCents(6000) + 172 + 233 + estimatedStripeFeeCents(4900));
    expect(s.processingFeesEstimated).toBe(true);
    expect(s.platformFeeCents).toBe(200 + 0 + 78 + 140 + 98);
    expect(s.netCents).toBe(s.grossCents - s.refundedCents - s.processingFeeCents - s.platformFeeCents);
    expect(s.netCents).toBe(24_183);
    expect(s.activeMembers).toBe(4);
    expect(s.mrrCents).toBe(4900 + 5000 + 4900);
    expect(s.outstanding).toEqual({ heldCents: 6000, heldCount: 1, pastDueCents: 4900, pastDueCount: 1 });
    expect(s.failedPayments.count).toBe(1);
    expect(s.failedPayments.recent[0]).toMatchObject({ statusLabel: "Failed", customerName: "Jordan Avery", kind: "membership" });
    expect(s.upcomingRenewals.map((x) => [x.memberName, x.planName, x.renewsLocal])).toEqual([
      ["Morgan Lee", "Adult monthly", "Dec 20"],
      ["Sam Patel", "Family yearly", "Dec 27"],
    ]);
    expect(s.disputes).toMatchObject({ openCount: 1, openCents: 7000 });
    expect(s.disputes.items[0]).toMatchObject({ statusLabel: "Needs response", reasonLabel: "Fraudulent", needsResponse: true, customerName: s.disputes.items[0].customerName });
    expect(s.payouts.inTransitCents).toBe(5000);
    expect(s.payouts.recent.map((p) => p.statusLabel)).toEqual(["In transit", "Paid"]);
    expect(s.payoutsReady).toBe(true);
    expect(s.lastSyncedAt).toBeNull();
  });

  it("supports last month and custom ranges", async () => {
    const last = await getFinanceSummary(ownerCtx(seeded.redbud), { preset: "last_month" });
    expect(last.period.label).toBe("November 2026");
    expect(last).toMatchObject({ grossCents: 5000, paymentCount: 1, processingFeeCents: 175, platformFeeCents: 100, netCents: 4725, refundedCents: 0 });
    const custom = await getFinanceSummary(ownerCtx(seeded.redbud), { preset: "custom", from: "2026-12-08", to: "2026-12-05" });
    expect(custom.period).toMatchObject({ from: "2026-12-05", to: "2026-12-08", label: "Dec 5 – Dec 8, 2026" });
    expect(custom.grossCents).toBe(6000 + 4900);
    expect(custom.otherCurrencies).toEqual(["eur"]);
  });

  it("resolves presets at the facility's month boundary", () => {
    // 11:30 PM Nov 30 in Chicago is already December in UTC.
    const p = resolvePeriod({ preset: "this_month" }, ZONE, new Date("2026-12-01T05:30:00Z"));
    expect(p).toMatchObject({ from: "2026-11-01", to: "2026-11-30", label: "November 2026" });
    expect(p.start.toISOString()).toBe("2026-11-01T05:00:00.000Z");
    expect(resolvePeriod({ preset: "last_30_days" }, ZONE, NOW)).toMatchObject({ from: "2026-11-16", to: "2026-12-15" });
    expect(resolvePeriod({ preset: "custom", from: "nope" }, ZONE, NOW).preset).toBe("this_month");
  });
});

describe("transactions", () => {
  it("lists newest first with status words and pages", async () => {
    const ctx = ownerCtx(seeded.redbud);
    const all = await listTransactions(ctx);
    expect(all.total).toBe(10);
    expect(all.pageSize).toBe(25);
    expect(all.items.map((i) => i.id)).toEqual([ids.t10, ids.t9, ids.t5, ids.t3, ids.t8, ids.t2, ids.t6, ids.t1, ids.t7].reduce((acc, id) => [...acc, id], [all.items[0].id]));
    const byId = new Map(all.items.map((i) => [i.id, i]));
    expect(byId.get(ids.t1)).toMatchObject({ statusLabel: "Paid", statusTone: "good", cardLabel: "Visa ending 4242", customerName: "Jordan Avery", occurredLocal: "Dec 2, 11:00 AM" });
    expect(byId.get(ids.t2)!.statusLabel).toBe("Refunded");
    expect(byId.get(ids.t3)).toMatchObject({ statusLabel: "Partly refunded", customerName: "Morgan Lee", membershipId: expect.any(String) });
    expect(byId.get(ids.t5)!.statusLabel).toBe("Failed");
    expect(byId.get(ids.t6)!.statusLabel).toBe("Released");
    expect(byId.get(ids.t9)!.statusLabel).toBe("Disputed");
    expect(all.items[0]).toMatchObject({ statusLabel: "Held", bookingId: ids.heldBooking });
    expect(all.items.some((i) => i.id === ids.cedar)).toBe(false);

    const page2 = await listTransactions(ctx, { page: 2, pageSize: 3 });
    expect(page2).toMatchObject({ total: 10, page: 2, pageSize: 3 });
    expect(page2.items.map((i) => i.id)).toEqual([ids.t5, ids.t3, ids.t8]);
    expect((await listTransactions(ctx, { pageSize: 1000 })).pageSize).toBe(100);
    expect((await listTransactions(ctx, { page: -3 })).page).toBe(1);
  });

  it("searches names, emails, card digits, descriptions and Stripe ids", async () => {
    const ctx = ownerCtx(seeded.redbud);
    const q = async (text: string) => (await listTransactions(ctx, { q: text })).items.map((i) => i.id).sort();
    expect((await q("jordan")).length).toBe(4); // two fixture payments, a failed renewal, and the live hold
    expect(await q("1881")).toEqual([ids.t3]);
    expect(await q("pi_t9")).toEqual([ids.t9]);
    expect(await q("in_t3")).toEqual([ids.t3]);
    expect(await q("SAM.PATEL@")).toEqual([ids.t2, ids.t6].sort());
    expect(await q("VIP")).toEqual([ids.t9]);
    expect(await q("100%")).toEqual([]);
    expect(await q("pi%t1")).toEqual([]); // % is a literal, not a wildcard
  });

  it("filters by kind, status and facility-local dates", async () => {
    const ctx = ownerCtx(seeded.redbud);
    const f = async (filters: Parameters<typeof listTransactions>[1]) => (await listTransactions(ctx, filters)).items.map((i) => i.id).sort();
    expect(await f({ kind: "membership" })).toEqual([ids.t3, ids.t5, ids.t10].sort());
    expect(await f({ status: "refunded" })).toEqual([ids.t2, ids.t3].sort());
    expect(await f({ status: "disputed" })).toEqual([ids.t9]);
    expect(await f({ status: "failed" })).toEqual([ids.t5]);
    expect(await f({ status: "canceled" })).toEqual([ids.t6]);
    expect(await f({ status: "authorized" })).toHaveLength(1);
    expect(await f({ status: "pending" })).toEqual([]);
    expect(await f({ status: "succeeded" })).toEqual([ids.t1, ids.t3, ids.t7, ids.t8, ids.t9, ids.t10].sort());
    expect(await f({ from: "2026-12-09", to: "2026-12-11" })).toEqual([ids.t5, ids.t9].sort());
  });

  it("shows one payment with refunds, fees and what can be refunded here", async () => {
    const ctx = ownerCtx(seeded.redbud);
    const t3 = await getTransaction(ctx, ids.t3);
    expect(t3).toMatchObject({
      kind: "membership",
      refundableCents: 3900,
      canRefund: true,
      refundNote: null,
      applicationFeeCents: 98,
      applicationFeeRefundedCents: 20,
      stripeFeeCents: 172,
      stripeDashboardUrl: null,
      stripePaymentIntentId: "pi_t3",
    });
    expect(t3!.refunds).toEqual([expect.objectContaining({ amountCents: 1000, byName: "Dana Reyes", statusLabel: "Refunded", reason: "Missed a week" })]);
    const t1 = await getTransaction(ctx, ids.t1);
    expect(t1).toMatchObject({ canRefund: false, refundNote: BOOKING_REFUND_NOTE, refundableCents: 10_000 });
    expect(await getTransaction(ctx, ids.t5)).toMatchObject({ canRefund: false, refundableCents: 0, failureMessage: "Card declined" });
    const t9 = await getTransaction(ctx, ids.t9);
    expect(t9!.disputes).toHaveLength(1);
    expect(await getTransaction(ctx, "not-a-uuid")).toBeNull();
  });

  it("links to the facility's own Stripe Dashboard in Stripe mode", async () => {
    setPaymentProviderForTests(stubStripeProvider());
    const t3 = await getTransaction(ownerCtx(seeded.redbud), ids.t3);
    expect(t3!.stripeDashboardUrl).toMatch(/^https:\/\/dashboard\.stripe\.com\/(test\/)?payments\/pi_t3$/);
  });
});

describe("CSV export", () => {
  it("escapes cells and guards against spreadsheet formulas", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("+1 555")).toBe("'+1 555");
    expect(csvCell("-cmd")).toBe("'-cmd");
    expect(csvCell("@import")).toBe("'@import");
    expect(csvCell("\tTAB")).toBe("'\tTAB");
    expect(csvCell("\rCR")).toBe("\"'\rCR\"");
    expect(csvCell("-12.50")).toBe("-12.50");
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell(null)).toBe("");
  });

  it("exports every filtered row with local times and decimal amounts", async () => {
    const { filename, csv } = await exportTransactionsCsv(ownerCtx(seeded.redbud));
    expect(filename).toBe("payments-redbud-2026-12-15.csv");
    expect(csv.endsWith("\r\n")).toBe(true);
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(11);
    expect(lines[0]).toBe(
      "Date (CT),Type,Description,Customer,Email,Status,Amount,Refunded,Tymo fee,Processing fee,Processing fee estimated,Net,Currency,Card,Stripe payment ID",
    );
    const t1 = lines.find((l) => l.endsWith(",pi_t1"))!;
    expect(t1).toBe("2026-12-02 11:00,Booking,\"N1 · Wed, Dec 2\",Jordan Avery,jordan.avery@example.com,Paid,100.00,0.00,2.00,3.20,no,94.80,USD,Visa ending 4242,pi_t1");
    const t9 = lines.find((l) => l.endsWith(",pi_t9"))!;
    expect(t9).toContain('"Champ, ""VIP"" night"');
    expect(t9).toContain("'=cmd|' /C calc'!A0");
    const t2 = lines.find((l) => l.endsWith(",pi_t2"))!;
    expect(t2).toContain(",Refunded,60.00,60.00,0.00,2.04,yes,-2.04,USD,");

    const members = await exportTransactionsCsv(ownerCtx(seeded.redbud), { kind: "membership", from: "2026-12-01" });
    expect(members.csv.trimEnd().split("\r\n")).toHaveLength(4);
    expect(members.filename).toBe("payments-redbud-2026-12-01-to-2026-12-15.csv");
  });

  it("writes every export to the financial audit log", async () => {
    const ctx = ownerCtx(seeded.redbud);
    await exportTransactionsCsv(ctx, { kind: "membership" });
    const rows = await h.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.tenantId, seeded.redbud.tenantId), eq(auditLog.action, "payment.export")));
    expect(rows).toHaveLength(1);
    expect(rows[0].actorId).toBe(ctx.userId);
    expect(rows[0].data).toMatchObject({ capped: false, filters: { kind: "membership" } });
  });
});

describe("payouts, disputes and Connect status", () => {
  it("lists only this facility's payouts and disputes", async () => {
    const ctx = ownerCtx(seeded.redbud);
    const list = await listPayouts(ctx);
    expect(list.map((p) => [p.amountCents, p.statusLabel, p.arrivalLocal])).toEqual([
      [5000, "In transit", "Dec 16"],
      [9000, "Paid", "Dec 12"],
    ]);
    expect(await listPayouts(ctx, { limit: 1 })).toHaveLength(1);
    const disputes = await listDisputes(ctx, { openOnly: true });
    expect(disputes).toHaveLength(1);
    expect(disputes[0]).toMatchObject({ amountCents: 7000, evidenceDueLocal: "Dec 21, 10:59 PM", openedLocal: "Dec 11" });
    await h.db.update(paymentDisputes).set({ status: "won" });
    expect(await listDisputes(ctx, { openOnly: true })).toHaveLength(0);
    expect((await listDisputes(ctx))[0].statusLabel).toBe("Won");
  });

  it("describes Connect status in words for any staff member", async () => {
    const r = seeded.redbud;
    const setT = (values: Partial<typeof tenants.$inferInsert>) => h.db.update(tenants).set(values).where(eq(tenants.id, r.tenantId));
    expect(await getConnectStatus(staffCtx(r))).toMatchObject({
      mode: "fake",
      connected: true,
      statusLabel: "Connected",
      statusTone: "good",
      feeLabel: "2% per payment",
      country: "US",
      currency: "usd",
      walletsReady: true,
      dashboardUrl: null,
      requirementsDue: [],
    });
    await setT({ platformFeeBps: 250, platformFeeFixedCents: 30 });
    expect((await getConnectStatus(ownerCtx(r))).feeLabel).toBe("2.5% + $0.30 per payment");
    await setT({ platformFeeBps: 0, platformFeeFixedCents: 0 });
    expect((await getConnectStatus(ownerCtx(r))).feeLabel).toBe("No Tymo fee");
    await setT({
      stripeChargesEnabled: false,
      stripePayoutsEnabled: false,
      stripeRequirementsDue: ["external_account", "company.tax_id", "individual.dob.day", "individual.dob.month"],
    });
    expect(await getConnectStatus(ownerCtx(r))).toMatchObject({
      statusLabel: "Needs details",
      requirementsDue: ["Bank account for payouts", "Business tax ID", "Owner's date of birth"],
    });
    await setT({ stripeDisabledReason: "rejected.fraud" });
    expect(await getConnectStatus(ownerCtx(r))).toMatchObject({ statusLabel: "Restricted", statusTone: "bad", disabledReason: expect.stringMatching(/closed/) });
    await setT({ stripeAccountId: null });
    expect(await getConnectStatus(ownerCtx(r))).toMatchObject({ statusLabel: "Not connected", connected: false });
  });
});

describe("permissions and isolation", () => {
  it("keeps staff out of money views and actions", async () => {
    const ctx = staffCtx(seeded.redbud);
    await expect(getFinanceSummary(ctx)).rejects.toBeInstanceOf(PermissionError);
    await expect(listTransactions(ctx)).rejects.toBeInstanceOf(PermissionError);
    await expect(getTransaction(ctx, ids.t3)).rejects.toBeInstanceOf(PermissionError);
    await expect(exportTransactionsCsv(ctx)).rejects.toBeInstanceOf(PermissionError);
    await expect(listPayouts(ctx)).rejects.toBeInstanceOf(PermissionError);
    await expect(listDisputes(ctx)).rejects.toBeInstanceOf(PermissionError);
    expect(await refundTransaction(ctx, { transactionId: ids.t3, amount: "full" })).toMatchObject({ ok: false, error: "forbidden" });
    expect(await syncWithStripe(ctx)).toMatchObject({ ok: false, error: "forbidden" });
    expect((await getConnectStatus(ctx)).connected).toBe(true);
  });

  it("never shows or refunds another facility's payment", async () => {
    const ctxA = ownerCtx(seeded.redbud);
    expect(await getTransaction(ctxA, ids.cedar)).toBeNull();
    expect(await refundTransaction(ctxA, { transactionId: ids.cedar, amount: "full" })).toMatchObject({ ok: false, error: "not_found" });
    expect(fakeState.refunds.size).toBe(0);
    const [cedarRow] = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.id, ids.cedar));
    expect(cedarRow.amountRefundedCents).toBe(0);
    const ctxB = ownerCtx(seeded.cedar);
    expect((await listTransactions(ctxB)).items.map((i) => i.id)).toEqual([ids.cedar]);
    expect(await listPayouts(ctxB)).toHaveLength(1);
  });
});

describe("refunds", () => {
  it("validates the amount and what can be refunded here", async () => {
    const ctx = ownerCtx(seeded.redbud);
    expect(await refundTransaction(ctx, { transactionId: ids.t3, amount: { cents: 0 } })).toMatchObject({ ok: false, error: "invalid" });
    expect(await refundTransaction(ctx, { transactionId: ids.t3, amount: { cents: 10.5 } })).toMatchObject({ ok: false, error: "invalid" });
    expect(await refundTransaction(ctx, { transactionId: ids.t3, amount: { cents: -100 } })).toMatchObject({ ok: false, error: "invalid" });
    expect(await refundTransaction(ctx, { transactionId: ids.t3, amount: { cents: 3901 } })).toEqual({
      ok: false,
      error: "invalid",
      message: "You can refund up to $39.00.",
    });
    expect(await refundTransaction(ctx, { transactionId: ids.t1, amount: "full" })).toMatchObject({ ok: false, error: "invalid", message: BOOKING_REFUND_NOTE });
    expect(await refundTransaction(ctx, { transactionId: ids.t5, amount: "full" })).toMatchObject({ ok: false, error: "invalid" });
    expect(await refundTransaction(ctx, { transactionId: "00000000-0000-4000-8000-000000000000", amount: "full" })).toMatchObject({ ok: false, error: "not_found" });
    expect(fakeState.refunds.size).toBe(0);
  });

  it("refunds part, then the rest, recording who did it and Tymo's fee returned", async () => {
    const r = seeded.redbud;
    const ctx = ownerCtx(r);
    const part = await refundTransaction(ctx, { transactionId: ids.t3, amount: { cents: 900 }, reason: "Pool closed" });
    expect(part).toEqual({ ok: true, message: "Refunded $9.00 to Morgan." });
    let [row] = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.id, ids.t3));
    expect(row.amountRefundedCents).toBe(1900);
    expect(row.applicationFeeRefundedCents).toBe(20 + applicationFeeRefundCents(900, 4900, 98));
    const refunds = await h.db.select().from(paymentRefunds).where(eq(paymentRefunds.transactionId, ids.t3));
    expect(refunds).toHaveLength(2);
    expect(refunds.find((x) => x.amountCents === 900)).toMatchObject({ initiatedByUserId: r.ownerId, reason: "Pool closed", status: "succeeded" });
    const fake = [...fakeState.refunds.values()];
    expect(fake).toHaveLength(1);
    expect(fake[0].metadata).toMatchObject({ tenant_id: r.tenantId, transaction_id: ids.t3, initiated_by: r.ownerId });
    const audit = await h.db.select().from(auditLog).where(and(eq(auditLog.action, "payment.refund"), eq(auditLog.targetId, ids.t3)));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "staff", actorId: r.ownerId, reason: "Pool closed" });

    expect(await refundTransaction(ctx, { transactionId: ids.t3, amount: "full" })).toMatchObject({ ok: true, message: "Refunded $30.00 to Morgan." });
    [row] = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.id, ids.t3));
    expect(row).toMatchObject({ amountRefundedCents: 4900, applicationFeeRefundedCents: 98 });
    expect(await refundTransaction(ctx, { transactionId: ids.t3, amount: "full" })).toMatchObject({ ok: false, error: "conflict" });
  });

  it("two refunds at once: one goes through", async () => {
    const ctx = ownerCtx(seeded.redbud);
    const results = await Promise.all([
      refundTransaction(ctx, { transactionId: ids.t10, amount: "full" }),
      refundTransaction(ctx, { transactionId: ids.t10, amount: "full" }),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.find((x) => !x.ok)).toMatchObject({ ok: false, error: "conflict" });
    expect([...fakeState.refunds.values()].filter((f) => f.paymentIntentId === "pi_t10")).toHaveLength(1);
    expect(await h.db.select().from(paymentRefunds).where(eq(paymentRefunds.transactionId, ids.t10))).toHaveLength(1);
  });

  it("a lost response records nothing, and the retry refunds exactly once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    setPaymentProviderForTests({
      ...fakePaymentProvider,
      refund: async (args) => {
        calls++;
        const result = await fakePaymentProvider.refund(args); // Stripe did it...
        if (calls === 1) throw new Error("socket hang up"); // ...but the answer never arrived.
        return result;
      },
    });
    const ctx = ownerCtx(seeded.redbud);
    const first = await refundTransaction(ctx, { transactionId: ids.t10, amount: { cents: 2000 } });
    expect(first).toMatchObject({ ok: false, error: "unavailable" });
    expect(JSON.stringify(first)).not.toMatch(/socket/);
    expect(await h.db.select().from(paymentRefunds).where(eq(paymentRefunds.transactionId, ids.t10))).toHaveLength(0);
    let [row] = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.id, ids.t10));
    expect(row.amountRefundedCents).toBe(0);

    const retry = await refundTransaction(ctx, { transactionId: ids.t10, amount: { cents: 2000 } });
    expect(retry.ok).toBe(true);
    expect(calls).toBe(2);
    expect([...fakeState.refunds.values()].filter((f) => f.paymentIntentId === "pi_t10")).toHaveLength(1);
    expect(await h.db.select().from(paymentRefunds).where(eq(paymentRefunds.transactionId, ids.t10))).toHaveLength(1);
    [row] = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.id, ids.t10));
    expect(row.amountRefundedCents).toBe(2000);
    expect(warn).toHaveBeenCalled();
  });

  it("limits refunds to 10 a minute per person", async () => {
    const ctx = ownerCtx(seeded.redbud);
    const missing = "00000000-0000-4000-8000-000000000000";
    for (let i = 0; i < 10; i++) expect((await refundTransaction(ctx, { transactionId: missing, amount: "full" })).ok).toBe(false);
    expect(await refundTransaction(ctx, { transactionId: ids.t3, amount: "full" })).toMatchObject({ ok: false, error: "rate_limited" });
    vi.setSystemTime(new Date(NOW.getTime() + 61_000));
    expect((await refundTransaction(ctx, { transactionId: ids.t3, amount: "full" })).ok).toBe(true);
  });
});

describe("sync with Stripe", () => {
  it("is a no-op in demo mode and limited to once a minute in Stripe mode", async () => {
    const ctx = ownerCtx(seeded.redbud);
    expect(await syncWithStripe(ctx)).toEqual({ ok: true, message: "Demo payments: nothing to sync." });
    setPaymentProviderForTests(stubStripeProvider({ listPayments: async () => [], listPayouts: async () => [] }));
    const first = await syncWithStripe(ctx);
    expect(first).toMatchObject({ ok: true });
    expect(first.message).toMatch(/Everything matches/);
    expect(await syncWithStripe(ctx)).toMatchObject({ ok: false, error: "rate_limited" });
    const s = await getFinanceSummary(ctx);
    expect(s.mode).toBe("stripe");
    expect(s.lastSyncedAt).toBe(NOW.toISOString());
  });
});
