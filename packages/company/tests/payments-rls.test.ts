import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { sql } from "drizzle-orm";
import { withSystem, withTenant } from "@tymo/db";
import {
  customers,
  membershipPlans,
  memberships,
  paymentDisputes,
  paymentRefunds,
  paymentTransactions,
  payouts,
} from "@tymo/db/schema";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";

/**
 * Row-level security on the payment tables, checked with raw SQL and no
 * tenant filter: the database itself keeps one facility's money records
 * away from another's, even if application code forgets a WHERE clause.
 */
let h: DbHandle;
let seeded: SeedResult;

const PAYMENT_TABLES = [
  "payment_transactions",
  "payment_refunds",
  "payment_disputes",
  "payouts",
  "membership_plans",
  "memberships",
] as const;

beforeAll(async () => {
  h = await setupTestDb();
  seeded = await resetAndSeed(h, { sampleBookings: true });
  const b = seeded.cedar.tenantId;
  // Give the second facility one row in every payment table.
  await withSystem(async (tx) => {
    const [c] = await tx
      .insert(customers)
      .values({ tenantId: b, name: "Riley Brooks", email: "riley.brooks@example.com", phone: "(405) 555-0190" })
      .returning({ id: customers.id });
    const [plan] = await tx
      .insert(membershipPlans)
      .values({ tenantId: b, name: "Court club monthly", priceCents: 3000, currency: "usd", interval: "month" })
      .returning({ id: membershipPlans.id });
    const [m] = await tx
      .insert(memberships)
      .values({
        tenantId: b,
        planId: plan.id,
        customerId: c.id,
        status: "active",
        publicToken: "rls-test-token-cedar-0001",
        priceCents: 3000,
        interval: "month",
      })
      .returning({ id: memberships.id });
    const [p] = await tx
      .insert(paymentTransactions)
      .values({
        tenantId: b,
        kind: "membership",
        membershipId: m.id,
        customerId: c.id,
        status: "succeeded",
        currency: "usd",
        amountCents: 3000,
        amountCapturedCents: 3000,
        stripePaymentIntentId: "pi_fake_rls_cedar",
      })
      .returning({ id: paymentTransactions.id });
    await tx.insert(paymentRefunds).values({ tenantId: b, transactionId: p.id, stripeRefundId: "re_fake_rls_cedar", amountCents: 500, currency: "usd", status: "succeeded" });
    await tx.insert(paymentDisputes).values({ tenantId: b, transactionId: p.id, stripeDisputeId: "dp_fake_rls_cedar", amountCents: 3000, currency: "usd", status: "needs_response" });
    await tx.insert(payouts).values({ tenantId: b, stripePayoutId: "po_fake_rls_cedar", amountCents: 2500, currency: "usd", status: "paid" });
  });
});

afterAll(async () => {
  await teardownTestDb(h);
});

describe("payment tables: facility A cannot see or touch facility B", () => {
  it("raw SQL inside withTenant(A) returns only A's rows in every payment table", async () => {
    const a = seeded.redbud.tenantId;
    const b = seeded.cedar.tenantId;
    for (const table of PAYMENT_TABLES) {
      const all = await withSystem(async (tx) => {
        const r = await tx.execute(sql.raw(`select count(*)::int as n from ${table} where tenant_id = '${b}'`));
        return (r as unknown as { rows: { n: number }[] }).rows[0].n;
      });
      expect(all, `${table} has a row for B`).toBeGreaterThan(0);

      await withTenant(a, async (tx) => {
        const r = await tx.execute(sql.raw(`select tenant_id from ${table}`));
        const rows = (r as unknown as { rows: { tenant_id: string }[] }).rows;
        expect(rows.every((row) => row.tenant_id === a), `${table} leaked another facility's rows`).toBe(true);
        const leak = await tx.execute(sql.raw(`select count(*)::int as n from ${table} where tenant_id = '${b}'`));
        expect((leak as unknown as { rows: { n: number }[] }).rows[0].n, `${table} shows B's rows to A`).toBe(0);
      });
    }
  });

  it("refuses writes into B from A's transaction and changes nothing on update", async () => {
    const a = seeded.redbud.tenantId;
    const b = seeded.cedar.tenantId;
    await expect(
      withTenant(a, (tx) =>
        tx.insert(payouts).values({ tenantId: b, stripePayoutId: "po_fake_intruder", amountCents: 1, currency: "usd", status: "paid" }),
      ),
    ).rejects.toThrow();
    const updated = await withTenant(a, (tx) =>
      tx.execute(sql`update payment_transactions set amount_refunded_cents = 3000 where stripe_payment_intent_id = 'pi_fake_rls_cedar' returning id`),
    );
    expect((updated as unknown as { rows: unknown[] }).rows).toHaveLength(0);
    const untouched = await withSystem(async (tx) => {
      const r = await tx.execute(sql`select amount_refunded_cents from payment_transactions where stripe_payment_intent_id = 'pi_fake_rls_cedar'`);
      return (r as unknown as { rows: { amount_refunded_cents: number }[] }).rows[0].amount_refunded_cents;
    });
    expect(untouched).toBe(0);
  });
});
