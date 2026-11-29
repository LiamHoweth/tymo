import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { and, eq } from "drizzle-orm";
import { auditLog, bookings, paymentDisputes, paymentRefunds, paymentTransactions, payouts, tenants } from "@tymo/db/schema";
import { fakeState } from "@tymo/platform/payments/fake-state";
import { applicationFeeRefundCents } from "@tymo/platform/payments/fees";
import { canTransition } from "@tymo/platform/payments/ledger";
import { applyPaymentEvents } from "@tymo/platform/payments/sync";
import { approveBooking, cancelBooking } from "@tymo/company/staff";
import { ownerCtx, requestBooking, staffCtx } from "./helpers/booking";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";
import { disputeInfo, event, ledgerRow, paymentDetails, payoutInfo, refundInfo } from "./helpers/payments";

// Tue Dec 1 2026, 9:00 AM Central.
const NOW = new Date("2026-12-01T15:00:00Z");
const SAT = "2026-12-05";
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
  vi.restoreAllMocks();
});
afterAll(async () => {
  await teardownTestDb(h);
});

async function bookingRow(id: string) {
  const [b] = await h.db.select().from(bookings).where(eq(bookings.id, id));
  return b;
}

async function auditActions(targetId: string) {
  const rows = await h.db.select().from(auditLog).where(eq(auditLog.targetId, targetId));
  return rows.map((r) => r.action);
}

/** An approved $60 booking (S3, 1 hour), its payment intent and metadata. */
async function approvedBooking() {
  const r = seeded.redbud;
  const req = await requestBooking(r, "S3", SAT, "09:00", 60);
  expect((await approveBooking(staffCtx(r), req.bookingId)).ok).toBe(true);
  const b = await bookingRow(req.bookingId);
  return { booking: b, pi: b.paymentIntentId!, metadata: { tenant_id: r.tenantId, booking_id: b.id } };
}

describe("status rules", () => {
  it("never regresses a terminal state", () => {
    expect(canTransition("succeeded", "authorized")).toBe(false);
    expect(canTransition("succeeded", "pending")).toBe(false);
    expect(canTransition("succeeded", "canceled")).toBe(false);
    expect(canTransition("authorized", "pending")).toBe(false);
    expect(canTransition("canceled", "authorized")).toBe(false);
    expect(canTransition("canceled", "succeeded")).toBe(true);
    expect(canTransition("failed", "succeeded")).toBe(true);
    expect(canTransition("pending", "authorized")).toBe(true);
    expect(canTransition("authorized", "succeeded")).toBe(true);
  });
});

describe("payment events", () => {
  it("updates a booking payment with Stripe's actual fees", async () => {
    const { pi, metadata, booking } = await approvedBooking();
    const report = await applyPaymentEvents([
      event({ kind: "payment", payment: paymentDetails({ paymentIntentId: pi, metadata, stripeFeeCents: 204, netCents: 5676 }) }, { accountId: ACCT, observedAt: at(5) }),
    ]);
    expect(report).toEqual({ applied: 1, duplicates: 0, ignored: 0 });
    const row = await ledgerRow(h.db, pi);
    expect(row).toMatchObject({
      tenantId: seeded.redbud.tenantId,
      kind: "booking",
      bookingId: booking.id,
      status: "succeeded",
      amountCapturedCents: 6000,
      applicationFeeCents: 120,
      stripeFeeCents: 204,
      netCents: 5676,
    });
    expect(row.stripeSyncedAt?.toISOString()).toBe(at(5).toISOString());
  });

  it("ignores payments that aren't Tymo's, other facilities' metadata and unknown accounts", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const report = await applyPaymentEvents([
      // Taken in the facility's own Stripe Dashboard: no booking id, no invoice.
      event({ kind: "payment", payment: paymentDetails({ paymentIntentId: "pi_dashboard_sale" }) }, { accountId: ACCT, observedAt: at(1) }),
      // Booking metadata naming another facility.
      event(
        {
          kind: "payment",
          payment: paymentDetails({
            paymentIntentId: "pi_wrong_tenant",
            metadata: { tenant_id: seeded.cedar.tenantId, booking_id: "00000000-0000-4000-8000-000000000000" },
          }),
        },
        { accountId: ACCT, observedAt: at(1) },
      ),
      // An account no facility owns.
      event(
        { kind: "payment", payment: paymentDetails({ paymentIntentId: "pi_unknown_acct", metadata: { tenant_id: seeded.redbud.tenantId, booking_id: "x" } }) },
        { accountId: "acct_nobody", observedAt: at(1) },
      ),
    ]);
    // Non-Tymo and mismatched payments are claimed and applied as no-ops; the unknown account is ignored.
    expect(report.duplicates).toBe(0);
    expect(report.ignored).toBe(1);
    const rows = await h.db.select().from(paymentTransactions);
    expect(rows).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
  });

  it("imports a membership invoice payment without a membership link", async () => {
    await applyPaymentEvents([
      event(
        { kind: "payment", payment: paymentDetails({ paymentIntentId: "pi_member_1", invoiceId: "in_123", amountCents: 4900, amountCapturedCents: 4900 }) },
        { accountId: ACCT, observedAt: at(1) },
      ),
    ]);
    const row = await ledgerRow(h.db, "pi_member_1");
    expect(row).toMatchObject({ kind: "membership", membershipId: null, stripeInvoiceId: "in_123", status: "succeeded", amountCapturedCents: 4900 });
  });

  it("applies a duplicate delivery once", async () => {
    const { pi, metadata } = await approvedBooking();
    const e = event({ kind: "payment", payment: paymentDetails({ paymentIntentId: pi, metadata, amountRefundedCents: 1000 }) }, { accountId: ACCT, observedAt: at(5), eventId: "evt_same" });
    const refund = event(
      { kind: "refund", refund: refundInfo({ refundId: "re_dash_1", paymentIntentId: pi, amountCents: 1000 }) },
      { accountId: ACCT, observedAt: at(6), eventId: "evt_refund_same" },
    );
    const first = await applyPaymentEvents([e, refund]);
    const second = await applyPaymentEvents([e, refund]);
    expect(first).toEqual({ applied: 2, duplicates: 0, ignored: 0 });
    expect(second).toEqual({ applied: 0, duplicates: 2, ignored: 0 });
    expect((await ledgerRow(h.db, pi)).amountRefundedCents).toBe(1000);
    expect(await h.db.select().from(paymentRefunds)).toHaveLength(1);
  });

  it("ignores an older snapshot that arrives after a newer one", async () => {
    const { pi, metadata } = await approvedBooking();
    await applyPaymentEvents([
      event({ kind: "payment", payment: paymentDetails({ paymentIntentId: pi, metadata, amountRefundedCents: 1500, stripeFeeCents: 204 }) }, { accountId: ACCT, observedAt: at(10) }),
      event(
        { kind: "payment", payment: paymentDetails({ paymentIntentId: pi, metadata, status: "authorized", amountCapturedCents: 0, amountRefundedCents: 0, stripeFeeCents: null }) },
        { accountId: ACCT, observedAt: at(2) },
      ),
    ]);
    const row = await ledgerRow(h.db, pi);
    expect(row).toMatchObject({ status: "succeeded", amountRefundedCents: 1500, stripeFeeCents: 204 });
    expect(row.stripeSyncedAt?.toISOString()).toBe(at(10).toISOString());
  });

  it("never moves a succeeded payment back, even on a newer snapshot", async () => {
    const { pi, metadata } = await approvedBooking();
    await applyPaymentEvents([
      event({ kind: "payment", payment: paymentDetails({ paymentIntentId: pi, metadata, status: "authorized", amountCapturedCents: 0 }) }, { accountId: ACCT, observedAt: at(30) }),
    ]);
    const row = await ledgerRow(h.db, pi);
    expect(row.status).toBe("succeeded");
    expect(row.amountCapturedCents).toBe(6000);
  });

  it("mirrors a refund made in the Stripe Dashboard onto the booking", async () => {
    const { pi, metadata, booking } = await approvedBooking();
    await applyPaymentEvents([
      event({ kind: "payment", payment: paymentDetails({ paymentIntentId: pi, metadata, amountRefundedCents: 2000 }) }, { accountId: ACCT, observedAt: at(5) }),
    ]);
    let b = await bookingRow(booking.id);
    expect(b).toMatchObject({ amountRefundedCents: 2000, paymentStatus: "partially_refunded", status: "approved" });
    expect(await auditActions(booking.id)).toContain("payment.refund_external");

    // The refund object itself (no Tymo metadata): recorded once, Tymo's fee untouched.
    await applyPaymentEvents([
      event({ kind: "refund", refund: refundInfo({ refundId: "re_dash_a", paymentIntentId: pi, amountCents: 2000 }) }, { accountId: ACCT, observedAt: at(6) }),
      event({ kind: "refund", refund: refundInfo({ refundId: "re_dash_b", chargeId: (await ledgerRow(h.db, pi)).stripeChargeId, amountCents: 4000 }) }, { accountId: ACCT, observedAt: at(7) }),
    ]);
    const row = await ledgerRow(h.db, pi);
    expect(row.amountRefundedCents).toBe(6000);
    expect(row.applicationFeeRefundedCents).toBe(0);
    b = await bookingRow(booking.id);
    expect(b).toMatchObject({ amountRefundedCents: 6000, paymentStatus: "refunded" });
    const mirrored = (await h.db.select().from(auditLog).where(and(eq(auditLog.targetId, booking.id), eq(auditLog.action, "payment.refund_external")))).length;
    expect(mirrored).toBe(2);
  });

  it("merges the webhook for a refund Tymo made without double counting", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "C2", SAT, "18:00", 120); // $120, fee $2.40
    await approveBooking(staffCtx(r), req.bookingId);
    const res = await cancelBooking(ownerCtx(r), { bookingId: req.bookingId, refund: "partial", amountCents: 4500, message: "Rain" });
    expect(res.ok).toBe(true);
    const pi = (await bookingRow(req.bookingId)).paymentIntentId!;
    const before = await ledgerRow(h.db, pi);
    const expectedFee = applicationFeeRefundCents(4500, 12000, 240);
    expect(before).toMatchObject({ amountRefundedCents: 4500, applicationFeeRefundedCents: expectedFee });
    const [stored] = await h.db.select().from(paymentRefunds);
    expect(stored).toMatchObject({ amountCents: 4500, initiatedByUserId: r.ownerId, status: "succeeded", reason: "Rain" });
    const fakeRefund = [...fakeState.refunds.values()][0];
    expect(fakeRefund.metadata).toMatchObject({ tenant_id: r.tenantId, booking_id: req.bookingId, initiated_by: r.ownerId });

    await applyPaymentEvents([
      event(
        { kind: "refund", refund: refundInfo({ refundId: stored.stripeRefundId, paymentIntentId: pi, amountCents: 4500, metadata: fakeRefund.metadata }) },
        { accountId: ACCT, observedAt: at(10) },
      ),
    ]);
    const after = await ledgerRow(h.db, pi);
    expect(after).toMatchObject({ amountRefundedCents: 4500, applicationFeeRefundedCents: expectedFee });
    const refunds = await h.db.select().from(paymentRefunds);
    expect(refunds).toHaveLength(1);
    expect(refunds[0].initiatedByUserId).toBe(r.ownerId);
    expect(await auditActions(req.bookingId)).not.toContain("payment.refund_external");
  });

  it("ignores refunds for payments that aren't in the ledger", async () => {
    await applyPaymentEvents([
      event({ kind: "refund", refund: refundInfo({ refundId: "re_other", paymentIntentId: "pi_not_ours" }) }, { accountId: ACCT, observedAt: at(1) }),
    ]);
    expect(await h.db.select().from(paymentRefunds)).toHaveLength(0);
  });
});

describe("dispute, payout and account events", () => {
  it("records a dispute, its status changes, and ignores stale snapshots", async () => {
    const { pi, booking, metadata } = await approvedBooking();
    // The engine doesn't know the charge id; Stripe's payment snapshot brings it.
    await applyPaymentEvents([
      event({ kind: "payment", payment: paymentDetails({ paymentIntentId: pi, metadata, chargeId: "ch_disputed" }) }, { accountId: ACCT, observedAt: at(5) }),
    ]);
    const chargeId = (await ledgerRow(h.db, pi)).stripeChargeId;
    expect(chargeId).toBe("ch_disputed");
    await applyPaymentEvents([
      event({ kind: "dispute", dispute: disputeInfo({ disputeId: "dp_1", chargeId }) }, { accountId: ACCT, observedAt: at(10) }),
    ]);
    let [d] = await h.db.select().from(paymentDisputes);
    expect(d).toMatchObject({ status: "needs_response", amountCents: 6000, reason: "fraudulent" });
    expect((await ledgerRow(h.db, pi)).disputeStatus).toBe("needs_response");

    await applyPaymentEvents([
      event({ kind: "dispute", dispute: disputeInfo({ disputeId: "dp_1", chargeId, status: "won" }) }, { accountId: ACCT, observedAt: at(20) }),
      event({ kind: "dispute", dispute: disputeInfo({ disputeId: "dp_1", chargeId, status: "under_review" }) }, { accountId: ACCT, observedAt: at(15) }),
    ]);
    [d] = await h.db.select().from(paymentDisputes);
    expect(d.status).toBe("won");
    const row = await ledgerRow(h.db, pi);
    expect(row.disputeStatus).toBe("won");
    const audits = await h.db.select().from(auditLog).where(and(eq(auditLog.action, "payment.dispute"), eq(auditLog.targetId, row.id)));
    expect(audits.map((a) => (a.data as { status: string }).status)).toEqual(["needs_response", "won"]);
    expect(booking.status).toBe("approved");
  });

  it("upserts payouts and keeps other facilities' payouts apart", async () => {
    await applyPaymentEvents([
      event({ kind: "payout", payout: payoutInfo({ payoutId: "po_1" }) }, { accountId: ACCT, observedAt: at(1) }),
      event({ kind: "payout", payout: payoutInfo({ payoutId: "po_1", status: "paid" }) }, { accountId: ACCT, observedAt: at(5) }),
      event({ kind: "payout", payout: payoutInfo({ payoutId: "po_1", status: "pending" }) }, { accountId: ACCT, observedAt: at(3) }),
      // Same payout id claimed by another facility's account: never touches Redbud's row.
      event({ kind: "payout", payout: payoutInfo({ payoutId: "po_1", status: "failed" }) }, { accountId: "acct_fake_cedar", observedAt: at(9) }),
    ]);
    const rows = await h.db.select().from(payouts);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenantId: seeded.redbud.tenantId, status: "paid", amountCents: 25_000 });
  });

  it("updates the facility's Connect status from account events, newest wins", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const account = (over: object) => ({
      accountId: ACCT,
      chargesEnabled: true,
      detailsSubmitted: true,
      payoutsEnabled: false,
      requirementsDue: ["external_account"],
      disabledReason: "requirements.past_due",
      ...over,
    });
    await applyPaymentEvents([
      event({ kind: "account", account: account({}) }, { accountId: ACCT, observedAt: at(10) }),
      event({ kind: "account", account: account({ payoutsEnabled: true, requirementsDue: [], disabledReason: null }) }, { accountId: ACCT, observedAt: at(5) }),
    ]);
    const [t] = await h.db.select().from(tenants).where(eq(tenants.id, seeded.redbud.tenantId));
    expect(t).toMatchObject({
      stripeChargesEnabled: true,
      stripePayoutsEnabled: false,
      stripeRequirementsDue: ["external_account"],
      stripeDisabledReason: "requirements.past_due",
    });
    expect(t.stripeAccountSyncedAt?.toISOString()).toBe(at(10).toISOString());
  });
});
