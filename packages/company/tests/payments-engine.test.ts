import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { eq } from "drizzle-orm";
import { bookings, paymentRefunds, paymentTransactions, tenants } from "@tymo/db/schema";
import { setPaymentProviderForTests } from "@tymo/platform/payments";
import { fakePaymentProvider, fakeVoidHold } from "@tymo/platform/payments/fake";
import { applicationFeeRefundCents, estimatedStripeFeeCents } from "@tymo/platform/payments/fees";
import { cancelByToken, preparePayment, submitRequest } from "@tymo/company/public";
import { approveBooking, cancelBooking, declineBooking, getBookingDetail } from "@tymo/company/staff";
import { runSweep } from "@tymo/company/jobs";
import { checkoutToCard, GOOD_CARD, ownerCtx, requestBooking, staffCtx } from "./helpers/booking";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";
import { ledgerRow } from "./helpers/payments";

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

async function setTenant(values: Partial<typeof tenants.$inferInsert>) {
  await h.db.update(tenants).set(values).where(eq(tenants.id, seeded.redbud.tenantId));
}

describe("booking engine writes the ledger", () => {
  it("request: an authorized row with fee, card, currency and customer", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "S3", SAT, "09:00", 60); // $60
    const b = await bookingRow(req.bookingId);
    const row = await ledgerRow(h.db, b.paymentIntentId!);
    expect(row).toMatchObject({
      tenantId: r.tenantId,
      kind: "booking",
      bookingId: b.id,
      customerId: b.customerId,
      status: "authorized",
      currency: "usd",
      amountCents: 6000,
      amountCapturedCents: 0,
      applicationFeeCents: 120,
      cardBrand: "visa",
      cardLast4: "4242",
    });
    expect(row.description).toMatch(/^S3 · Sat, Dec 5 · 9:00–10:00 AM CT$/);
    expect(row.stripeSyncedAt).toBeNull();
  });

  it("approve: succeeded with the captured amount", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "Indoor", SAT, "17:00", 90); // $120
    await approveBooking(staffCtx(r), req.bookingId);
    const row = await ledgerRow(h.db, (await bookingRow(req.bookingId)).paymentIntentId!);
    expect(row).toMatchObject({ status: "succeeded", amountCapturedCents: 12000, applicationFeeCents: 240 });
  });

  it("capture failure: failed with the reason kept for staff", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "C1", SAT, "15:00", 60);
    const pi = (await bookingRow(req.bookingId)).paymentIntentId!;
    fakeVoidHold(pi);
    expect(await approveBooking(staffCtx(r), req.bookingId)).toMatchObject({ ok: false, error: "capture_failed" });
    const row = await ledgerRow(h.db, pi);
    expect(row).toMatchObject({ status: "failed", amountCapturedCents: 0, failureCode: "capture_failed" });
    expect(row.failureMessage).toMatch(/cannot capture/);
  });

  it("decline and customer cancel of a request: released", async () => {
    const r = seeded.redbud;
    const a = await requestBooking(r, "S1", SAT, "12:00", 60);
    const b = await requestBooking(r, "S2", SAT, "12:00", 60);
    await declineBooking(staffCtx(r), a.bookingId, "Tournament");
    await cancelByToken("redbud", b.publicToken);
    expect((await ledgerRow(h.db, (await bookingRow(a.bookingId)).paymentIntentId!)).status).toBe("canceled");
    expect((await ledgerRow(h.db, (await bookingRow(b.bookingId)).paymentIntentId!)).status).toBe("canceled");
  });

  it("customer cancel after approval: a refund row with no staff member, Tymo's fee returned", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "N3", "2026-12-04", "18:00", 60); // $60, 3 days out
    await approveBooking(ownerCtx(r), req.bookingId);
    expect(await cancelByToken("redbud", req.publicToken)).toMatchObject({ ok: true, refundedCents: 6000 });
    const pi = (await bookingRow(req.bookingId)).paymentIntentId!;
    const row = await ledgerRow(h.db, pi);
    expect(row).toMatchObject({ status: "succeeded", amountRefundedCents: 6000, applicationFeeRefundedCents: 120 });
    const [refund] = await h.db.select().from(paymentRefunds).where(eq(paymentRefunds.transactionId, row.id));
    expect(refund).toMatchObject({ amountCents: 6000, status: "succeeded", initiatedByUserId: null });
  });

  it("owner partial refund on cancel: refund row by the owner, proportional fee returned", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "C2", SAT, "18:00", 120); // $120
    await approveBooking(staffCtx(r), req.bookingId);
    await cancelBooking(ownerCtx(r), { bookingId: req.bookingId, refund: "partial", amountCents: 4500 });
    const row = await ledgerRow(h.db, (await bookingRow(req.bookingId)).paymentIntentId!);
    expect(row).toMatchObject({ amountRefundedCents: 4500, applicationFeeRefundedCents: applicationFeeRefundCents(4500, 12000, 240) });
    const [refund] = await h.db.select().from(paymentRefunds).where(eq(paymentRefunds.transactionId, row.id));
    expect(refund).toMatchObject({ amountCents: 4500, initiatedByUserId: r.ownerId });
  });

  it("sweep expiry: released", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "S2", SAT, "14:00", 60);
    await runSweep(new Date(NOW.getTime() + 48 * 3600_000 + 60_000));
    expect((await bookingRow(req.bookingId)).status).toBe("expired");
    expect((await ledgerRow(h.db, (await bookingRow(req.bookingId)).paymentIntentId!)).status).toBe("canceled");
  });

  it("abandoned checkouts never enter the ledger", async () => {
    const r = seeded.redbud;
    await checkoutToCard(r, "S3", SAT, "14:00");
    await runSweep(new Date(NOW.getTime() + 11 * 60_000));
    expect(await h.db.select().from(paymentTransactions)).toHaveLength(0);
  });

  it("two Send request taps on one checkout make one booking and one ledger row", async () => {
    const r = seeded.redbud;
    const { checkoutToken, hold } = await checkoutToCard(r, "C3", SAT, "09:00");
    const [a, b] = await Promise.all([
      submitRequest("redbud", { checkoutToken, fakeCardNumber: GOOD_CARD }),
      submitRequest("redbud", { checkoutToken, fakeCardNumber: GOOD_CARD }),
    ]);
    expect([a, b].filter((x) => x.ok)).toHaveLength(1);
    expect((await bookingRow(hold.bookingId)).status).toBe("requested");
    const rows = await h.db.select().from(paymentTransactions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bookingId: hold.bookingId, status: "authorized" });
  });

  it("staff booking detail prefers Stripe's actual processing fee over the estimate", async () => {
    const r = seeded.redbud;
    const req = await requestBooking(r, "Indoor", SAT, "17:00", 90); // $120
    await approveBooking(staffCtx(r), req.bookingId);
    const before = await getBookingDetail(ownerCtx(r), req.bookingId);
    expect(before!.payoutCents).toBe(12000 - 240 - estimatedStripeFeeCents(12000));
    const pi = (await bookingRow(req.bookingId)).paymentIntentId!;
    await h.db.update(paymentTransactions).set({ stripeFeeCents: 378 }).where(eq(paymentTransactions.stripePaymentIntentId, pi));
    const after = await getBookingDetail(ownerCtx(r), req.bookingId);
    expect(after!.payoutCents).toBe(12000 - 240 - 378);
    expect(after!.tymoFeeCents).toBe(240);
  });
});

describe("fees and currency", () => {
  it("uses the facility's fee override", async () => {
    await setTenant({ platformFeeBps: 350 });
    const createHold = vi.spyOn(fakePaymentProvider, "createHold");
    const req = await requestBooking(seeded.redbud, "S3", SAT, "09:00", 60); // $60
    expect(createHold).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 6000, applicationFeeCents: 210 }));
    expect((await bookingRow(req.bookingId)).applicationFeeCents).toBe(210);
  });

  it("adds the fixed part of the fee", async () => {
    await setTenant({ platformFeeBps: 200, platformFeeFixedCents: 30 });
    const req = await requestBooking(seeded.redbud, "S3", SAT, "09:00", 60);
    const b = await bookingRow(req.bookingId);
    expect(b.applicationFeeCents).toBe(150);
    expect((await ledgerRow(h.db, b.paymentIntentId!)).applicationFeeCents).toBe(150);
  });

  it("never charges a fee larger than the payment, and a 0 override means no fee", async () => {
    await setTenant({ platformFeeBps: 2000, platformFeeFixedCents: 100_000 });
    const capped = await requestBooking(seeded.redbud, "S3", SAT, "09:00", 60);
    expect((await bookingRow(capped.bookingId)).applicationFeeCents).toBe(6000);
    await setTenant({ platformFeeBps: 0, platformFeeFixedCents: 0 });
    const none = await requestBooking(seeded.redbud, "S2", SAT, "09:00", 60);
    expect((await bookingRow(none.bookingId)).applicationFeeCents).toBe(0);
  });

  it("charges in the facility's currency", async () => {
    await setTenant({ currency: "cad" });
    const createHold = vi.spyOn(fakePaymentProvider, "createHold");
    const req = await requestBooking(seeded.redbud, "S3", SAT, "09:00", 60);
    expect(createHold).toHaveBeenCalledWith(expect.objectContaining({ currency: "cad" }));
    const b = await bookingRow(req.bookingId);
    expect(b.currency).toBe("cad");
    expect((await ledgerRow(h.db, b.paymentIntentId!)).currency).toBe("cad");
  });
});

describe("provider errors stay server-side", () => {
  it("shows customers friendly copy, never the provider's message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setPaymentProviderForTests({
      ...fakePaymentProvider,
      createHold: async () => {
        throw new Error("Invalid API Key provided: sk_test_internal_detail");
      },
    });
    const r = seeded.redbud;
    await expect(checkoutToCard(r, "S3", SAT, "09:00")).rejects.toThrow(/preparePayment: payment_error/);
    const { startCheckout, saveCheckoutDetails } = await import("@tymo/company/public");
    const start = await startCheckout("redbud", { resourceId: r.resources.S2, startsAt: "2026-12-05T16:00:00.000Z", durationMinutes: 60 });
    if (!start.ok) throw new Error(start.error);
    await saveCheckoutDetails("redbud", start.hold.checkoutToken, { name: "Sam Patel", email: "sam@example.com", phone: "405-555-0123", waiverAccepted: true });
    const res = await preparePayment("redbud", start.hold.checkoutToken);
    expect(res).toMatchObject({ ok: false, error: "payment_error" });
    expect(JSON.stringify(res)).not.toMatch(/sk_test|API Key/);
    expect(warn.mock.calls.flat().join(" ")).toMatch(/sk_test_internal_detail/);
  });
});
