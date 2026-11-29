import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { and, eq } from "drizzle-orm";
import { auditLog, bookings, paymentTransactions, payouts, stripeEvents, tenants } from "@tymo/db/schema";
import { setPaymentProviderForTests } from "@tymo/platform/payments";
import { reconcileTenant } from "@tymo/platform/payments/reconcile";
import type { PaymentDetails, PayoutInfo } from "@tymo/platform/payments/types";
import { resetReconcileThrottle, runSweep } from "@tymo/company/jobs";
import { requestBooking } from "./helpers/booking";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";
import { ledgerRow, paymentDetails, payoutInfo, stubStripeProvider } from "./helpers/payments";

// Tue Dec 1 2026, 9:00 AM Central.
const NOW = new Date("2026-12-01T15:00:00Z");
const SAT = "2026-12-05";

let h: DbHandle;
let seeded: SeedResult;

beforeAll(async () => {
  h = await setupTestDb();
});
beforeEach(async () => {
  vi.setSystemTime(NOW);
  seeded = await resetAndSeed(h, { now: NOW });
  resetReconcileThrottle();
});
afterEach(() => {
  setPaymentProviderForTests(null);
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

/** Two requested bookings in the ledger (made with the fake), then Stripe's view of them. */
async function scenario() {
  const r = seeded.redbud;
  const held = await requestBooking(r, "S1", SAT, "09:00", 60);
  const missing = await requestBooking(r, "S2", SAT, "09:00", 60);
  const heldPi = (await bookingRow(held.bookingId)).paymentIntentId!;
  const missingPi = (await bookingRow(missing.bookingId)).paymentIntentId!;
  // Pretend the second booking's ledger row was lost (a missed write).
  await h.db.delete(paymentTransactions).where(eq(paymentTransactions.stripePaymentIntentId, missingPi));
  const meta = (bookingId: string) => ({ tenant_id: r.tenantId, booking_id: bookingId });
  const stripePayments: PaymentDetails[] = [
    // Held in Tymo, but Stripe already captured it (e.g. captured in the Dashboard).
    paymentDetails({ paymentIntentId: heldPi, metadata: meta(held.bookingId), amountCents: 6000, amountCapturedCents: 6000, stripeFeeCents: 204 }),
    // Not in the ledger at all.
    paymentDetails({ paymentIntentId: missingPi, metadata: meta(missing.bookingId), status: "authorized", amountCapturedCents: 0, stripeFeeCents: null, netCents: null }),
    // A sale the facility made in its own Dashboard: never imported.
    paymentDetails({ paymentIntentId: "pi_counter_sale", metadata: {} }),
  ];
  const stripePayouts: PayoutInfo[] = [payoutInfo({ payoutId: "po_recon_1", status: "paid" })];
  return { heldPi, missingPi, stripePayments, stripePayouts };
}

describe("reconcileTenant", () => {
  it("does nothing in demo (fake) mode", async () => {
    expect(await reconcileTenant(seeded.redbud.tenantId)).toEqual({ checked: 0, inserted: 0, updated: 0, discrepancies: [] });
    expect(await h.db.select().from(auditLog).where(eq(auditLog.action, "payment.reconcile"))).toHaveLength(0);
  });

  it("adds missing payments, fixes mismatched ones, ignores non-Tymo sales, and is idempotent", async () => {
    const { heldPi, missingPi, stripePayments, stripePayouts } = await scenario();
    const listPayments = vi.fn(async () => stripePayments);
    setPaymentProviderForTests(
      stubStripeProvider({
        listPayments,
        listPayouts: async () => stripePayouts,
        getAccountStatus: async () => ({
          chargesEnabled: true,
          detailsSubmitted: true,
          payoutsEnabled: false,
          requirementsDue: ["external_account"],
          disabledReason: "requirements.past_due",
        }),
      }),
    );
    const report = await reconcileTenant(seeded.redbud.tenantId);
    expect(report).toMatchObject({ checked: 4, inserted: 2, updated: 1 });
    expect(report.discrepancies.join("\n")).toMatch(new RegExp(`${missingPi}: missing in Tymo`));
    expect(report.discrepancies.join("\n")).toMatch(new RegExp(`${heldPi}: Held in Tymo, Paid in Stripe`));
    expect(listPayments).toHaveBeenCalledWith(expect.objectContaining({ stripeAccountId: "acct_fake_redbud", limit: 100, createdAfter: new Date(NOW.getTime() - 30 * 24 * 3600_000) }));

    expect(await ledgerRow(h.db, heldPi)).toMatchObject({ status: "succeeded", amountCapturedCents: 6000, stripeFeeCents: 204 });
    expect(await ledgerRow(h.db, missingPi)).toMatchObject({ status: "authorized", kind: "booking" });
    expect(await ledgerRow(h.db, "pi_counter_sale")).toBeUndefined();
    expect(await h.db.select().from(payouts).where(eq(payouts.stripePayoutId, "po_recon_1"))).toHaveLength(1);
    // Connect status refreshed; reads never write webhook de-duplication rows.
    const [t] = await h.db.select().from(tenants).where(eq(tenants.id, seeded.redbud.tenantId));
    expect(t).toMatchObject({ stripePayoutsEnabled: false, stripeRequirementsDue: ["external_account"], stripeDisabledReason: "requirements.past_due" });
    expect(await h.db.select().from(stripeEvents)).toHaveLength(0);
    const audits = await h.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "payment.reconcile"), eq(auditLog.tenantId, seeded.redbud.tenantId)));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "system", data: expect.objectContaining({ checked: 4, inserted: 2, updated: 1 }) });

    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    const again = await reconcileTenant(seeded.redbud.tenantId);
    expect(again).toMatchObject({ checked: 4, inserted: 0, updated: 0, discrepancies: [] });
  });

  it("flags a payment Stripe shows differently when the ledger can't move backwards", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "S3", SAT, "09:00", 60);
    const pi = (await bookingRow(req.bookingId)).paymentIntentId!;
    await h.db.update(paymentTransactions).set({ status: "succeeded", amountCapturedCents: 6000 }).where(eq(paymentTransactions.stripePaymentIntentId, pi));
    setPaymentProviderForTests(
      stubStripeProvider({
        listPayments: async () => [paymentDetails({ paymentIntentId: pi, metadata: { tenant_id: r.tenantId, booking_id: req.bookingId }, status: "canceled", amountCapturedCents: 0 })],
        listPayouts: async () => [],
      }),
    );
    const report = await reconcileTenant(r.tenantId);
    expect((await ledgerRow(h.db, pi)).status).toBe("succeeded");
    expect(report.discrepancies.join("\n")).toMatch(/Paid in Tymo but Released in Stripe/);
  });
});

describe("sweep", () => {
  it("reconciles each facility at most once an hour in Stripe mode", async () => {
    const listPayments = vi.fn(async () => [] as PaymentDetails[]);
    setPaymentProviderForTests(stubStripeProvider({ listPayments, listPayouts: async () => [] }));
    const first = await runSweep(NOW);
    expect(first.tenantsReconciled).toBe(2);
    expect(listPayments).toHaveBeenCalledTimes(2);
    const soon = await runSweep(new Date(NOW.getTime() + 30 * 60_000));
    expect(soon.tenantsReconciled).toBe(0);
    expect(listPayments).toHaveBeenCalledTimes(2);
    const later = await runSweep(new Date(NOW.getTime() + 61 * 60_000));
    expect(later.tenantsReconciled).toBe(2);
    expect(listPayments).toHaveBeenCalledTimes(4);
  });

  it("keeps sweeping when reconciliation fails, and skips it in demo mode", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    setPaymentProviderForTests(
      stubStripeProvider({
        listPayments: async () => {
          throw new Error("Stripe is down");
        },
      }),
    );
    const report = await runSweep(NOW);
    expect(report.tenantsReconciled).toBe(0);
    expect(error).toHaveBeenCalled();
    setPaymentProviderForTests(null);
    resetReconcileThrottle();
    expect((await runSweep(NOW)).tenantsReconciled).toBe(0);
  });
});
