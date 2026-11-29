import { eq } from "drizzle-orm";
import { DateTime } from "luxon";
import type { Db } from "@tymo/db/client";
import { auditLog, customers, membershipPlans, memberships, paymentTransactions, tenants } from "@tymo/db/schema";
import { applicationFeeCents, estimatedStripeFeeCents, resolveFeeBps } from "@tymo/platform/payments/fees";
import { randomToken } from "./core/util";

/**
 * Demo membership plans, members and their ledger rows for one seeded
 * tenant. Called by seed.ts only when sample data is requested (local dev
 * and the demo), never for a real facility. Fictional people only (public
 * repo). No `server-only` (scripts/seed.ts runs it with tsx).
 *
 * Plans get no Stripe Price here: one is created lazily on the first
 * checkout in whichever payments mode is running. Members carry fake
 * Stripe ids (cus_fake_seed_..., sub_fake_seed_...), which the fake
 * provider accepts for cancel, resume and simulated renewals.
 */

type Interval = "week" | "month" | "year";

interface PlanSpec {
  key: "adult" | "youth" | "annual";
  name: string;
  description: string;
  priceCents: number;
  interval: Interval;
}

const PLANS: PlanSpec[] = [
  {
    key: "adult",
    name: "Adult league monthly",
    description: "Weeknight adult league play plus open-field nights for players 18 and up.",
    priceCents: 4500,
    interval: "month",
  },
  {
    key: "youth",
    name: "Youth training monthly",
    description: "Weekly skills sessions for ages 8 to 14, plus weekend open-field time.",
    priceCents: 3500,
    interval: "month",
  },
  {
    key: "annual",
    name: "Annual open-field pass",
    description: "Open-field time on any free grass field, all year.",
    priceCents: 39000,
    interval: "year",
  },
];

interface MemberSpec {
  name: string;
  email: string;
  phone: string;
  plan: PlanSpec["key"];
  status: "active" | "past_due" | "canceled" | "pending";
  /** Paid invoices (first payment + renewals). */
  paid: number;
  /** Days since the current period started (pending: minutes since checkout opened, see below). */
  daysIntoPeriod: number;
  card: [string, string];
  /** The renewal that started the current period failed. */
  renewalFailed?: boolean;
  /** Days ago the member asked to cancel at period end. */
  cancelRequestedDaysAgo?: number;
  /** Cancelled: days since the subscription ended. */
  endedDaysAgo?: number;
}

const MEMBERS: MemberSpec[] = [
  { name: "Jamie Ortiz", email: "jamie.ortiz@example.com", phone: "(405) 555-0181", plan: "adult", status: "active", paid: 3, daysIntoPeriod: 10, card: ["visa", "4242"] },
  { name: "Priya Raman", email: "priya.raman@example.com", phone: "(405) 555-0186", plan: "youth", status: "active", paid: 2, daysIntoPeriod: 4, card: ["mastercard", "4444"] },
  {
    name: "Chris Walker",
    email: "chris.walker@example.com",
    phone: "(405) 555-0190",
    plan: "adult",
    status: "past_due",
    paid: 2,
    daysIntoPeriod: 2,
    card: ["visa", "0341"],
    renewalFailed: true,
  },
  {
    name: "Alex Kim",
    email: "alex.kim@example.com",
    phone: "(405) 555-0194",
    plan: "annual",
    status: "active",
    paid: 1,
    daysIntoPeriod: 120,
    card: ["visa", "1881"],
    cancelRequestedDaysAgo: 5,
  },
  {
    name: "Robin Hayes",
    email: "robin.hayes@example.com",
    phone: "(405) 555-0197",
    plan: "youth",
    status: "canceled",
    paid: 2,
    daysIntoPeriod: 0,
    card: ["mastercard", "5100"],
    endedDaysAgo: 14,
    cancelRequestedDaysAgo: 24,
  },
  { name: "Jesse Park", email: "jesse.park@example.com", phone: "(405) 555-0199", plan: "adult", status: "pending", paid: 0, daysIntoPeriod: 0, card: ["visa", "4242"] },
];

const DAY_MS = 24 * 3600 * 1000;

function plusIntervals(at: Date, interval: Interval, n: number): Date {
  const d = DateTime.fromJSDate(at, { zone: "utc" });
  return (interval === "week" ? d.plus({ weeks: n }) : interval === "month" ? d.plus({ months: n }) : d.plus({ years: n })).toJSDate();
}

/** Same rule as env.tymoFeeBps (env itself is server-only). */
function defaultFeeBps(): number {
  if (process.env.TYMO_FEE_BPS) return Number(process.env.TYMO_FEE_BPS);
  return process.env.NODE_ENV === "production" ? 0 : 200;
}

export async function seedMemberships(db: Db, opts: { tenantId: string; now: Date; stripeAccountId: string | null }): Promise<void> {
  const { tenantId, now } = opts;
  const [tenant] = await db
    .select({ currency: tenants.currency, platformFeeBps: tenants.platformFeeBps })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (!tenant) throw new Error(`seedMemberships: no tenant ${tenantId}`);
  const currency = tenant.currency;
  const feeBps = resolveFeeBps(tenant.platformFeeBps, defaultFeeBps());
  // Stripe-style ids are globally unique; tag them per tenant.
  const tag = tenantId.replace(/-/g, "").slice(0, 8);

  const planIds: Record<string, string> = {};
  const planNames: Record<string, string> = {};
  const created = new Date(now.getTime() - 200 * DAY_MS);
  for (const [i, p] of PLANS.entries()) {
    const [row] = await db
      .insert(membershipPlans)
      .values({
        tenantId,
        name: p.name,
        description: p.description,
        priceCents: p.priceCents,
        currency,
        interval: p.interval,
        intervalCount: 1,
        active: true,
        sortOrder: i,
        createdAt: created,
        updatedAt: created,
      })
      .returning({ id: membershipPlans.id });
    planIds[p.key] = row.id;
    planNames[p.key] = p.name;
  }

  let n = 0;
  for (const [i, spec] of MEMBERS.entries()) {
    const plan = PLANS.find((p) => p.key === spec.plan)!;
    const idx = i + 1;
    const [customer] = await db
      .insert(customers)
      .values({ tenantId, name: spec.name, email: spec.email, phone: spec.phone, createdAt: now })
      .returning({ id: customers.id });

    if (spec.status === "pending") {
      const openedAt = new Date(now.getTime() - 20 * 60 * 1000);
      const [m] = await db
        .insert(memberships)
        .values({
          tenantId,
          planId: planIds[spec.plan],
          customerId: customer.id,
          status: "pending",
          publicToken: randomToken(),
          priceCents: plan.priceCents,
          currency,
          interval: plan.interval,
          intervalCount: 1,
          stripeCheckoutSessionId: `cs_fake_seed_${tag}_${idx}`,
          createdAt: openedAt,
          updatedAt: openedAt,
        })
        .returning({ id: memberships.id });
      await db.insert(auditLog).values({
        tenantId,
        actorType: "customer",
        actorId: customer.id,
        action: "membership.create",
        targetType: "membership",
        targetId: m.id,
        data: { planId: planIds[spec.plan], priceCents: plan.priceCents, currency },
        createdAt: openedAt,
      });
      continue;
    }

    // Period boundaries: invoices at the start of each paid period, plus a failed one for past due.
    const periods = spec.paid + (spec.renewalFailed ? 1 : 0);
    const endedAt = spec.endedDaysAgo !== undefined ? new Date(now.getTime() - spec.endedDaysAgo * DAY_MS) : null;
    // A cancelled membership's last period ended `endedDaysAgo` ago.
    const currentStart = endedAt ? plusIntervals(endedAt, plan.interval, -1) : new Date(now.getTime() - spec.daysIntoPeriod * DAY_MS);
    const firstStart = plusIntervals(currentStart, plan.interval, -(periods - 1));
    const currentEnd = plusIntervals(currentStart, plan.interval, 1);
    const canceledAt =
      spec.cancelRequestedDaysAgo !== undefined ? new Date(now.getTime() - spec.cancelRequestedDaysAgo * DAY_MS) : null;
    const lastSync = endedAt ?? canceledAt ?? currentStart;

    const [m] = await db
      .insert(memberships)
      .values({
        tenantId,
        planId: planIds[spec.plan],
        customerId: customer.id,
        status: spec.status,
        publicToken: randomToken(),
        priceCents: plan.priceCents,
        currency,
        interval: plan.interval,
        intervalCount: 1,
        stripeCheckoutSessionId: `cs_fake_seed_${tag}_${idx}`,
        stripeCustomerId: `cus_fake_seed_${tag}_${idx}`,
        stripeSubscriptionId: `sub_fake_seed_${tag}_${idx}`,
        currentPeriodStart: currentStart,
        currentPeriodEnd: currentEnd,
        cancelAtPeriodEnd: spec.status === "active" && canceledAt !== null,
        canceledAt,
        endedAt,
        lastPaymentError: spec.renewalFailed ? "Card declined" : null,
        stripeSyncedAt: lastSync,
        createdAt: new Date(firstStart.getTime() - 5 * 60 * 1000),
        updatedAt: lastSync,
        version: periods + 1,
      })
      .returning({ id: memberships.id });

    const history: (typeof auditLog.$inferInsert)[] = [
      {
        tenantId,
        actorType: "customer",
        actorId: customer.id,
        action: "membership.create",
        targetType: "membership",
        targetId: m.id,
        data: { planId: planIds[spec.plan], priceCents: plan.priceCents, currency },
        createdAt: new Date(firstStart.getTime() - 5 * 60 * 1000),
      },
      {
        tenantId,
        actorType: "system",
        action: "membership.status",
        targetType: "membership",
        targetId: m.id,
        data: { from: "pending", to: "active", source: "customer.subscription.created" },
        createdAt: firstStart,
      },
    ];

    for (let k = 0; k < periods; k++) {
      n++;
      const at = plusIntervals(firstStart, plan.interval, k);
      const failed = spec.renewalFailed && k === periods - 1;
      const amount = plan.priceCents;
      const fee = applicationFeeCents(amount, feeBps);
      const stripeFee = estimatedStripeFeeCents(amount);
      await db.insert(paymentTransactions).values({
        tenantId,
        kind: "membership",
        membershipId: m.id,
        customerId: customer.id,
        status: failed ? "failed" : "succeeded",
        currency,
        amountCents: amount,
        amountCapturedCents: failed ? 0 : amount,
        applicationFeeCents: failed ? null : fee,
        stripeFeeCents: failed ? null : stripeFee,
        netCents: failed ? null : amount - stripeFee - fee,
        settlementCurrency: failed ? null : currency,
        description: `${planNames[spec.plan]} · ${k === 0 ? "first payment" : "renewal"}`,
        cardBrand: spec.card[0],
        cardLast4: spec.card[1],
        failureCode: failed ? "card_declined" : null,
        failureMessage: failed ? "Your card was declined." : null,
        stripePaymentIntentId: `pi_fake_seed_${tag}_m${n}`,
        stripeChargeId: `ch_fake_seed_${tag}_m${n}`,
        stripeInvoiceId: `in_fake_seed_${tag}_m${n}`,
        livemode: false,
        occurredAt: at,
        stripeSyncedAt: at,
        createdAt: at,
        updatedAt: at,
      });
      if (failed) {
        history.push(
          {
            tenantId,
            actorType: "system",
            action: "membership.status",
            targetType: "membership",
            targetId: m.id,
            data: { from: "active", to: "past_due", source: "customer.subscription.updated" },
            createdAt: at,
          },
          {
            tenantId,
            actorType: "system",
            action: "membership.payment_failed",
            targetType: "membership",
            targetId: m.id,
            data: { invoiceId: `in_fake_seed_${tag}_m${n}`, message: "Card declined", attempt: 1 },
            createdAt: at,
          },
        );
      }
    }

    if (canceledAt) {
      history.push({
        tenantId,
        actorType: "system",
        action: "membership.cancel_at_period_end",
        targetType: "membership",
        targetId: m.id,
        data: { cancelAtPeriodEnd: true, periodEnd: currentEnd.toISOString(), source: "customer.subscription.updated" },
        createdAt: canceledAt,
      });
    }
    if (endedAt) {
      history.push({
        tenantId,
        actorType: "system",
        action: "membership.status",
        targetType: "membership",
        targetId: m.id,
        data: { from: "active", to: "canceled", source: "customer.subscription.deleted" },
        createdAt: endedAt,
      });
    }
    await db.insert(auditLog).values(history);
  }
}
