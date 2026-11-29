import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { eq } from "drizzle-orm";
import { paymentTransactions, payouts } from "@tymo/db/schema";
import { seed } from "@tymo/company/seed";
import { getFinanceSummary } from "@tymo/company/finance";
import { cancelBooking } from "@tymo/company/staff";
import { ownerCtx } from "./helpers/booking";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle } from "./helpers/db";

const NOW = new Date("2026-12-01T15:00:00Z");

let h: DbHandle;

beforeAll(async () => {
  h = await setupTestDb();
  vi.setSystemTime(NOW);
});
afterAll(async () => {
  vi.useRealTimers();
  await teardownTestDb(h);
});

describe("demo seed with payments", () => {
  it("puts sample payments and payouts in the ledger and can be re-run after money moved", async () => {
    const first = await resetAndSeed(h, { now: NOW, sampleBookings: true });
    const r = first.redbud;
    const bookingRows = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.kind, "booking"));
    expect(bookingRows.filter((x) => x.tenantId === r.tenantId)).toHaveLength(7);
    expect(bookingRows.filter((x) => x.tenantId === first.cedar.tenantId)).toHaveLength(1);
    expect(await h.db.select().from(payouts).where(eq(payouts.tenantId, r.tenantId))).toHaveLength(3);
    const summary = await getFinanceSummary(ownerCtx(r));
    expect(summary.outstanding.heldCount).toBe(3);
    expect(summary.payoutsReady).toBe(true);

    // A refund adds rows that reference bookings and staff; seeding again must still replace everything.
    expect((await cancelBooking(ownerCtx(r), { bookingId: r.bookings.a2.id, refund: "full" })).ok).toBe(true);
    const again = await seed(h.db, { now: NOW, sampleBookings: true });
    expect(again.redbud.tenantId).not.toBe(r.tenantId);
    const rows = await h.db.select().from(paymentTransactions).where(eq(paymentTransactions.tenantId, again.redbud.tenantId));
    expect(rows.filter((x) => x.kind === "booking")).toHaveLength(7);
  });
});
