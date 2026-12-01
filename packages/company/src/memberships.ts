import "server-only";
import { and, asc, desc, eq, ilike, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { withSystem, withTenant, type Tx } from "@tymo/db";
import { auditLog, customers, membershipPlans, memberships, paymentTransactions, tenants, users } from "@tymo/db/schema";
import { companyUrls } from "@tymo/shared/company-clients";
import { env, stripeKeyMode } from "@tymo/shared/env";
import { formatCard } from "@tymo/shared/format";
import { currencyExponent, formatMoney, intervalLabel, minimumChargeMinor, roundToChargeable } from "@tymo/shared/money";
import type {
  BillingInterval,
  FakeCheckoutView,
  FinanceActionResult,
  MembershipDetail,
  MembershipFilters,
  MembershipListItem,
  MembershipPage,
  MembershipPlanView,
  MembershipStatus,
  PlanInput,
  PublicMembershipView,
  PublicPlan,
  StartMembershipInput,
  StartMembershipResult,
  Tone,
  TransactionListItem,
} from "@tymo/shared/payments";
import type { FacilityPublic, StaffContext } from "@tymo/shared/types";
import { can, PermissionError } from "@tymo/platform/auth/permissions";
import { getPaymentProvider } from "@tymo/platform/payments";
import { fakeCompleteCheckout, fakeRememberSubscription, fakeRenew } from "@tymo/platform/payments/fake-billing";
import { applicationFeePercent, resolveFeeBps } from "@tymo/platform/payments/fees";
import { applyPaymentEvents } from "@tymo/platform/payments/sync";
import { applyCheckoutSnapshot, applySubscriptionSnapshot } from "@tymo/platform/payments/sync-billing";
import type { PaymentProvider, SubscriptionInfo } from "@tymo/platform/payments/types";
import { rateLimit } from "@tymo/platform/security/rate-limit";
import { writeAudit } from "./core/audit";
import { isEmail, isUuid, normalizeEmail, normalizePhone } from "./core/rules";
import { dt } from "./core/time";
import { HOUR, MINUTE, randomToken } from "./core/util";
import { tenantById, tenantBySlug, toFacilityPublic, type TenantRow } from "./internal";

/**
 * Memberships: facility-defined recurring plans billed with Stripe Billing
 * on the facility's connected account. Staff functions run inside
 * withTenant and check permissions server-side (memberships.view,
 * memberships.manage, plans.manage from @tymo/platform/auth/permissions).
 * Public functions find the facility by slug and the member by an opaque
 * public token.
 *
 * A membership is never marked active because a browser came back from
 * checkout: status changes only from verified provider state (webhook
 * events, or a server-side read of the Checkout Session / subscription).
 * Provider calls never happen inside a database transaction.
 */

type PlanRow = typeof membershipPlans.$inferSelect;
type MembershipRow = typeof memberships.$inferSelect;
type CustomerRow = typeof customers.$inferSelect;

const DAY = 24 * HOUR;
const MAX_PRICE_MINOR = 10_000_000;
const INTERVALS: readonly BillingInterval[] = ["week", "month", "year"];
/** Statuses that count as a current member (plan member counts, duplicate checks). */
const CURRENT: MembershipStatus[] = ["active", "trialing", "past_due", "unpaid"];
/** Statuses with a live subscription that can still be cancelled or renewed. */
const LIVE: MembershipStatus[] = ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"];
const GROUPS: Record<"active" | "past_due" | "canceled" | "pending", MembershipStatus[]> = {
  active: ["active", "trialing"],
  past_due: ["past_due", "unpaid", "incomplete"],
  canceled: ["canceled", "expired", "incomplete_expired"],
  pending: ["pending"],
};
const PENDING_TTL_MS = DAY;

const FORBIDDEN_PLANS: FinanceActionResult = {
  ok: false,
  error: "forbidden",
  message: "Only the owner can change membership plans.",
};
const FORBIDDEN_MANAGE: FinanceActionResult = {
  ok: false,
  error: "forbidden",
  message: "Only the owner can change memberships.",
};
const NOT_FOUND: FinanceActionResult = { ok: false, error: "not_found", message: "We couldn't find that membership." };

// ---------------------------------------------------------------- labels

function moneyLabel(minor: number, currency: string): string {
  const exp = currencyExponent(currency);
  if (exp > 0 && minor % 10 ** exp === 0) {
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: currency.toUpperCase(),
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      }).format(minor / 10 ** exp);
    } catch {
      // fall through to the full format
    }
  }
  return formatMoney(minor, currency);
}

/** "$49/month", "$49.50/month", "$120 every 3 months". */
export function planPriceLabel(priceCents: number, currency: string, interval: BillingInterval, intervalCount = 1): string {
  const every = intervalLabel(interval, intervalCount);
  const money = moneyLabel(priceCents, currency);
  return every.startsWith("/") ? `${money}${every}` : `${money} ${every}`;
}

/** "Dec 31" */
const dayLabel = (at: Date, zone: string) => dt(at, zone).toFormat("LLL d");
/** "Nov 28, 4:05 PM" */
const whenLabel = (at: Date, zone: string) => dt(at, zone).toFormat("LLL d, h:mm a");
/** "Nov 28, 2026" */
const dateLabel = (at: Date, zone: string) => dt(at, zone).toFormat("LLL d, yyyy");

const STATUS_WORDS: Record<MembershipStatus, string> = {
  pending: "Waiting for payment",
  expired: "Checkout expired",
  incomplete: "Waiting for payment",
  incomplete_expired: "Checkout expired",
  trialing: "Active",
  active: "Active",
  past_due: "Payment failed",
  unpaid: "Payment failed",
  paused: "Paused",
  canceled: "Cancelled",
};

/** Staff-facing status in words. */
function staffStatus(m: MembershipRow, zone: string): { label: string; tone: Tone } {
  switch (m.status) {
    case "active":
    case "trialing":
      if (m.cancelAtPeriodEnd && m.currentPeriodEnd) return { label: `Cancels ${dayLabel(m.currentPeriodEnd, zone)}`, tone: "waiting" };
      return { label: "Active", tone: "good" };
    case "past_due":
    case "unpaid":
      return { label: "Payment failed", tone: "bad" };
    case "pending":
    case "incomplete":
      return { label: "Waiting for payment", tone: "waiting" };
    default:
      return { label: STATUS_WORDS[m.status], tone: "neutral" };
  }
}

function renewsAt(m: MembershipRow): Date | null {
  if (m.cancelAtPeriodEnd) return null;
  return ["active", "trialing", "past_due"].includes(m.status) ? m.currentPeriodEnd : null;
}

function endsAt(m: MembershipRow): Date | null {
  if (m.status === "canceled") return m.endedAt ?? m.canceledAt;
  return m.cancelAtPeriodEnd ? m.currentPeriodEnd : null;
}

function planView(p: PlanRow, memberCount: number): MembershipPlanView {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    priceCents: p.priceCents,
    currency: p.currency,
    interval: p.interval,
    intervalCount: p.intervalCount,
    priceLabel: planPriceLabel(p.priceCents, p.currency, p.interval, p.intervalCount),
    active: p.active && !p.archivedAt,
    memberCount,
  };
}

function listItem(m: MembershipRow, c: Pick<CustomerRow, "name" | "email">, planName: string, zone: string): MembershipListItem {
  const s = staffStatus(m, zone);
  const renews = renewsAt(m);
  const ends = endsAt(m);
  return {
    id: m.id,
    memberName: c.name,
    memberEmail: c.email,
    planName,
    priceLabel: planPriceLabel(m.priceCents, m.currency, m.interval, m.intervalCount),
    status: m.status,
    statusLabel: s.label,
    statusTone: s.tone,
    renewsLocal: renews ? dayLabel(renews, zone) : null,
    endsLocal: ends ? dayLabel(ends, zone) : null,
    cancelAtPeriodEnd: m.cancelAtPeriodEnd,
    startedLocal: dateLabel(m.createdAt, zone),
  };
}

type LedgerRow = typeof paymentTransactions.$inferSelect;

/** Ledger row -> list item (memberships' own small mapper; finance.ts has the full one). */
function transactionItem(row: LedgerRow, c: Pick<CustomerRow, "name" | "email"> | null, zone: string): TransactionListItem {
  let statusLabel = "Pending";
  let statusTone: Tone = "waiting";
  const refunded = row.amountRefundedCents;
  if (row.disputeStatus && !["won", "warning_closed"].includes(row.disputeStatus)) {
    statusLabel = "Disputed";
    statusTone = "bad";
  } else if (row.status === "succeeded" && refunded > 0) {
    const full = refunded >= (row.amountCapturedCents || row.amountCents);
    statusLabel = full ? "Refunded" : "Partly refunded";
    statusTone = "neutral";
  } else if (row.status === "succeeded") {
    statusLabel = "Paid";
    statusTone = "good";
  } else if (row.status === "authorized") {
    statusLabel = "Held";
  } else if (row.status === "failed") {
    statusLabel = "Failed";
    statusTone = "bad";
  } else if (row.status === "canceled") {
    statusLabel = "Released";
    statusTone = "neutral";
  }
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    occurredLocal: whenLabel(row.occurredAt, zone),
    kind: row.kind,
    description: row.description ?? "Membership payment",
    customerName: c?.name ?? null,
    customerEmail: c?.email ?? null,
    amountCents: row.amountCents,
    amountRefundedCents: row.amountRefundedCents,
    currency: row.currency,
    statusLabel,
    statusTone,
    cardLabel: formatCard(row.cardBrand, row.cardLast4),
    bookingId: row.bookingId,
    membershipId: row.membershipId,
  };
}

function historyText(
  a: typeof auditLog.$inferSelect,
  staffNames: Map<string, string>,
  zone: string,
): string {
  const who = a.actorType === "staff" && a.actorId ? (staffNames.get(a.actorId) ?? "staff") : null;
  const by = who ? ` by ${who}` : "";
  const d = (a.data ?? {}) as Record<string, unknown>;
  switch (a.action) {
    case "membership.create":
      return "Checkout started";
    case "membership.status": {
      const to = d.to as MembershipStatus | undefined;
      return `Status: ${to && STATUS_WORDS[to] ? STATUS_WORDS[to] : String(to ?? "changed")}${by}`;
    }
    case "membership.cancel":
      return d.when === "now" ? `Cancelled now${by}` : `Set to cancel at the end of the period${by}`;
    case "membership.resume":
      return `Cancellation undone${by}`;
    case "membership.cancel_at_period_end": {
      const end = typeof d.periodEnd === "string" ? new Date(d.periodEnd) : null;
      if (!d.cancelAtPeriodEnd) return `Cancellation undone${by}`;
      return end ? `Set to cancel on ${dayLabel(end, zone)}${by}` : `Set to cancel at the end of the period${by}`;
    }
    case "membership.payment_failed":
      return `Payment failed: ${String(d.message ?? "card declined")}`;
    case "membership.renewal_simulated":
      return `Demo renewal (${d.outcome === "failed" ? "failed" : "paid"})${by}`;
    default:
      return a.action;
  }
}

// ---------------------------------------------------------------- helpers

function tymoFeePercent(t: TenantRow): number {
  return applicationFeePercent(resolveFeeBps(t.platformFeeBps, env.tymoFeeBps));
}

function memberPageUrl(slug: string, token: string): string {
  return `${companyUrls(slug).web}/book/${slug}/memberships/m/${token}`;
}

function membershipsCanceledUrl(slug: string): string {
  return `${companyUrls(slug).web}/book/${slug}/memberships?canceled=1`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Stripe mode needs a connected account that can take charges; the fake always can. */
function canTakePayments(t: TenantRow, provider: PaymentProvider): boolean {
  if (provider.mode === "fake") return true;
  return !!t.stripeAccountId && t.stripeChargesEnabled;
}

async function loadMembership(tx: Tx, tenantId: string, membershipId: string) {
  const [row] = await tx
    .select({ m: memberships, plan: membershipPlans, customer: customers })
    .from(memberships)
    .innerJoin(membershipPlans, and(eq(membershipPlans.id, memberships.planId), eq(membershipPlans.tenantId, memberships.tenantId)))
    .innerJoin(customers, and(eq(customers.id, memberships.customerId), eq(customers.tenantId, memberships.tenantId)))
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, membershipId)))
    .limit(1);
  return row ?? null;
}

async function loadMembershipByToken(tx: Tx, tenantId: string, token: string) {
  const [row] = await tx
    .select({ m: memberships, plan: membershipPlans, customer: customers })
    .from(memberships)
    .innerJoin(membershipPlans, and(eq(membershipPlans.id, memberships.planId), eq(membershipPlans.tenantId, memberships.tenantId)))
    .innerJoin(customers, and(eq(customers.id, memberships.customerId), eq(customers.tenantId, memberships.tenantId)))
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.publicToken, token)))
    .limit(1);
  return row ?? null;
}

const looksLikePublicToken = (token: unknown): token is string =>
  typeof token === "string" && /^[A-Za-z0-9_-]{20,128}$/.test(token);
const looksLikeSessionId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_]{6,255}$/.test(id);

/** Make sure the plan has a Price on the facility's account for its current amount and interval. */
async function ensurePlanPrice(provider: PaymentProvider, t: TenantRow, plan: PlanRow): Promise<string> {
  if (plan.stripePriceId) return plan.stripePriceId;
  const { productId, priceId } = await provider.ensurePlanPrice({
    stripeAccountId: t.stripeAccountId,
    planId: plan.id,
    tenantId: t.id,
    productId: plan.stripeProductId,
    name: plan.name,
    description: plan.description,
    unitAmountCents: plan.priceCents,
    currency: plan.currency,
    interval: plan.interval,
    intervalCount: plan.intervalCount,
    // updatedAt keeps a price change back to an old amount from reusing an archived price.
    idempotencyKey: `plan-price-${plan.id}-${plan.priceCents}-${plan.currency}-${plan.interval}-${plan.intervalCount}-${plan.updatedAt.getTime()}`,
  });
  await withTenant(t.id, async (tx) => {
    await tx
      .update(membershipPlans)
      .set({ stripeProductId: productId })
      .where(and(eq(membershipPlans.tenantId, t.id), eq(membershipPlans.id, plan.id), isNull(membershipPlans.stripeProductId)));
    // Only store the price if the plan still has the amount it was made for.
    await tx
      .update(membershipPlans)
      .set({ stripePriceId: priceId })
      .where(
        and(
          eq(membershipPlans.tenantId, t.id),
          eq(membershipPlans.id, plan.id),
          isNull(membershipPlans.stripePriceId),
          eq(membershipPlans.priceCents, plan.priceCents),
          eq(membershipPlans.interval, plan.interval),
          eq(membershipPlans.intervalCount, plan.intervalCount),
        ),
      );
  });
  return priceId;
}

interface ValidPlan {
  name: string;
  description: string | null;
  priceCents: number;
  interval: BillingInterval;
  intervalCount: number;
  active: boolean;
}

function validatePlan(input: Partial<PlanInput>, base: ValidPlan | null, currency: string): { ok: true; plan: ValidPlan } | { ok: false; message: string } {
  const name = input.name !== undefined ? String(input.name ?? "").trim() : base?.name;
  if (!name || name.length > 80) return { ok: false, message: "Give the plan a name of 1 to 80 characters." };
  const rawDescription = input.description !== undefined ? input.description : base?.description;
  const description = rawDescription ? String(rawDescription).trim() || null : null;
  if (description && description.length > 300) return { ok: false, message: "Keep the description to 300 characters." };
  const priceCents = input.priceCents !== undefined ? input.priceCents : base?.priceCents;
  const min = minimumChargeMinor(currency);
  if (typeof priceCents !== "number" || !Number.isInteger(priceCents)) return { ok: false, message: "Enter a price." };
  if (priceCents < min) return { ok: false, message: `The price must be at least ${formatMoney(min, currency)}.` };
  if (priceCents > MAX_PRICE_MINOR) return { ok: false, message: `The price can't be more than ${formatMoney(MAX_PRICE_MINOR, currency)}.` };
  if (roundToChargeable(priceCents, currency) !== priceCents) return { ok: false, message: "That price can't be charged in this currency." };
  const interval = input.interval !== undefined ? input.interval : base?.interval;
  if (!interval || !INTERVALS.includes(interval)) return { ok: false, message: "Choose weekly, monthly or yearly billing." };
  const intervalCount = input.intervalCount !== undefined && input.intervalCount !== null ? input.intervalCount : (base?.intervalCount ?? 1);
  if (!Number.isInteger(intervalCount) || intervalCount < 1 || intervalCount > 12) {
    return { ok: false, message: "Bill every 1 to 12 periods." };
  }
  const active = input.active !== undefined ? input.active !== false : (base?.active ?? true);
  return { ok: true, plan: { name, description, priceCents, interval, intervalCount, active } };
}

// ---------------------------------------------------------------- staff

/** Every plan (active first) with member counts. Requires memberships.view. */
export async function listPlans(ctx: StaffContext): Promise<MembershipPlanView[]> {
  if (!can(ctx.role, "memberships.view")) throw new PermissionError("memberships.view");
  return withTenant(ctx.tenantId, async (tx) => {
    const plans = await tx
      .select()
      .from(membershipPlans)
      .where(eq(membershipPlans.tenantId, ctx.tenantId))
      .orderBy(desc(membershipPlans.active), asc(membershipPlans.sortOrder), asc(membershipPlans.createdAt));
    const counts = await tx
      .select({ planId: memberships.planId, n: sql<number>`count(*)::int` })
      .from(memberships)
      .where(and(eq(memberships.tenantId, ctx.tenantId), inArray(memberships.status, CURRENT.filter((s) => s !== "unpaid"))))
      .groupBy(memberships.planId);
    const byPlan = new Map(counts.map((c) => [c.planId, Number(c.n)]));
    return plans.map((p) => planView(p, byPlan.get(p.id) ?? 0));
  });
}

/** Requires plans.manage (owner). */
export async function createPlan(ctx: StaffContext, input: PlanInput): Promise<FinanceActionResult & { planId?: string }> {
  if (!can(ctx.role, "plans.manage")) return FORBIDDEN_PLANS;
  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    const v = validatePlan(input ?? ({} as PlanInput), null, t.currency);
    if (!v.ok) return { ok: false as const, error: "invalid" as const, message: v.message };
    const [{ maxOrder }] = await tx
      .select({ maxOrder: sql<number>`coalesce(max(${membershipPlans.sortOrder}), -1)::int` })
      .from(membershipPlans)
      .where(eq(membershipPlans.tenantId, ctx.tenantId));
    const now = new Date();
    const [plan] = await tx
      .insert(membershipPlans)
      .values({
        tenantId: ctx.tenantId,
        name: v.plan.name,
        description: v.plan.description,
        priceCents: v.plan.priceCents,
        currency: t.currency,
        interval: v.plan.interval,
        intervalCount: v.plan.intervalCount,
        active: v.plan.active,
        sortOrder: Number(maxOrder) + 1,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: membershipPlans.id });
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: "staff",
      actorId: ctx.userId,
      action: "plan.create",
      targetType: "membership_plan",
      targetId: plan.id,
      data: { ...v.plan, currency: t.currency },
      at: now,
    });
    return { ok: true as const, message: `${v.plan.name} created.`, planId: plan.id };
  });
}

/** Price or interval changes create a new Stripe Price; existing members keep theirs. Requires plans.manage. */
export async function updatePlan(ctx: StaffContext, planId: string, input: Partial<PlanInput>): Promise<FinanceActionResult> {
  if (!can(ctx.role, "plans.manage")) return FORBIDDEN_PLANS;
  if (!isUuid(planId)) return { ok: false, error: "not_found", message: "We couldn't find that plan." };
  const out = await withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    const [plan] = await tx
      .select()
      .from(membershipPlans)
      .where(and(eq(membershipPlans.tenantId, ctx.tenantId), eq(membershipPlans.id, planId)))
      .for("update")
      .limit(1);
    if (!plan) return { result: { ok: false, error: "not_found", message: "We couldn't find that plan." } as FinanceActionResult };
    const v = validatePlan(input ?? {}, { ...plan, active: plan.active }, plan.currency);
    if (!v.ok) return { result: { ok: false, error: "invalid", message: v.message } as FinanceActionResult };
    const priceChanged =
      v.plan.priceCents !== plan.priceCents || v.plan.interval !== plan.interval || v.plan.intervalCount !== plan.intervalCount;
    const now = new Date();
    await tx
      .update(membershipPlans)
      .set({
        name: v.plan.name,
        description: v.plan.description,
        priceCents: v.plan.priceCents,
        interval: v.plan.interval,
        intervalCount: v.plan.intervalCount,
        active: v.plan.active,
        archivedAt: v.plan.active ? null : plan.archivedAt,
        ...(priceChanged ? { stripePriceId: null } : {}),
        updatedAt: now,
      })
      .where(and(eq(membershipPlans.tenantId, ctx.tenantId), eq(membershipPlans.id, planId)));
    const changes: Record<string, unknown> = {};
    for (const key of ["name", "description", "priceCents", "interval", "intervalCount", "active"] as const) {
      if (v.plan[key] !== plan[key]) changes[key] = { from: plan[key], to: v.plan[key] };
    }
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: "staff",
      actorId: ctx.userId,
      action: "plan.update",
      targetType: "membership_plan",
      targetId: planId,
      data: changes,
      at: now,
    });
    return {
      result: {
        ok: true,
        message: priceChanged ? `${v.plan.name} saved. New members pay the new price; current members keep theirs.` : `${v.plan.name} saved.`,
      } as FinanceActionResult,
      archivePriceId: priceChanged ? plan.stripePriceId : null,
      tenant: t,
    };
  });
  if (out.archivePriceId && out.tenant) {
    try {
      const provider = await getPaymentProvider();
      await provider.archivePrice({ stripeAccountId: out.tenant.stripeAccountId, priceId: out.archivePriceId });
    } catch (err) {
      console.warn(`[memberships] archive old price ${out.archivePriceId} failed: ${errorText(err)}`);
    }
  }
  return out.result;
}

/** Stop selling a plan; existing members keep renewing. Requires plans.manage. */
export async function archivePlan(ctx: StaffContext, planId: string): Promise<FinanceActionResult> {
  if (!can(ctx.role, "plans.manage")) return FORBIDDEN_PLANS;
  if (!isUuid(planId)) return { ok: false, error: "not_found", message: "We couldn't find that plan." };
  return withTenant(ctx.tenantId, async (tx) => {
    const [plan] = await tx
      .select()
      .from(membershipPlans)
      .where(and(eq(membershipPlans.tenantId, ctx.tenantId), eq(membershipPlans.id, planId)))
      .limit(1);
    if (!plan) return { ok: false, error: "not_found", message: "We couldn't find that plan." };
    if (plan.archivedAt) return { ok: true, message: `${plan.name} is already archived.` };
    const now = new Date();
    // The Stripe Price stays active: existing subscriptions keep renewing on it,
    // and the plan can be offered again later.
    await tx
      .update(membershipPlans)
      .set({ active: false, archivedAt: now, updatedAt: now })
      .where(and(eq(membershipPlans.tenantId, ctx.tenantId), eq(membershipPlans.id, planId)));
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: "staff",
      actorId: ctx.userId,
      action: "plan.archive",
      targetType: "membership_plan",
      targetId: planId,
      at: now,
    });
    return { ok: true, message: `${plan.name} is no longer for sale. Current members keep renewing.` };
  });
}

/** Requires memberships.view. */
export async function listMemberships(ctx: StaffContext, filters: MembershipFilters = {}): Promise<MembershipPage> {
  if (!can(ctx.role, "memberships.view")) throw new PermissionError("memberships.view");
  const page = Math.max(1, Math.floor(Number(filters.page) || 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(filters.pageSize) || 25)));
  const q = String(filters.q ?? "").trim().slice(0, 100);
  const group = filters.status && filters.status !== "all" ? GROUPS[filters.status] : null;

  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    const conds: SQL[] = [eq(memberships.tenantId, ctx.tenantId)];
    if (q) {
      const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      conds.push(or(ilike(customers.name, pattern), ilike(customers.email, pattern))!);
    }
    const searchWhere = and(...conds);
    const where = group ? and(searchWhere, inArray(memberships.status, group)) : searchWhere;
    const joinCustomer = and(eq(customers.id, memberships.customerId), eq(customers.tenantId, memberships.tenantId));
    const joinPlan = and(eq(membershipPlans.id, memberships.planId), eq(membershipPlans.tenantId, memberships.tenantId));

    const rows = await tx
      .select({ m: memberships, customer: { name: customers.name, email: customers.email }, planName: membershipPlans.name })
      .from(memberships)
      .innerJoin(customers, joinCustomer)
      .innerJoin(membershipPlans, joinPlan)
      .where(where)
      .orderBy(desc(memberships.createdAt), desc(memberships.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [{ total }] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(memberships)
      .innerJoin(customers, joinCustomer)
      .where(where);
    const byStatus = await tx
      .select({ status: memberships.status, n: sql<number>`count(*)::int` })
      .from(memberships)
      .innerJoin(customers, joinCustomer)
      .where(searchWhere)
      .groupBy(memberships.status);
    const counts = { active: 0, past_due: 0, canceled: 0, pending: 0 };
    for (const { status, n } of byStatus) {
      for (const key of Object.keys(GROUPS) as (keyof typeof GROUPS)[]) {
        if (GROUPS[key].includes(status)) counts[key] += Number(n);
      }
    }
    return {
      items: rows.map((r) => listItem(r.m, r.customer, r.planName, t.timeZone)),
      total: Number(total),
      page,
      pageSize,
      counts,
    };
  });
}

/** Null when missing or another facility's. Requires memberships.view. */
export async function getMembership(ctx: StaffContext, membershipId: string): Promise<MembershipDetail | null> {
  if (!can(ctx.role, "memberships.view")) throw new PermissionError("memberships.view");
  if (!isUuid(membershipId)) return null;
  const provider = await getPaymentProvider();
  return withTenant(ctx.tenantId, async (tx) => {
    const row = await loadMembership(tx, ctx.tenantId, membershipId);
    if (!row) return null;
    const t = await tenantById(tx, ctx.tenantId);
    const zone = t.timeZone;
    const { m, plan, customer } = row;

    const ledger = await tx
      .select()
      .from(paymentTransactions)
      .where(and(eq(paymentTransactions.tenantId, ctx.tenantId), eq(paymentTransactions.membershipId, m.id)))
      .orderBy(desc(paymentTransactions.occurredAt), desc(paymentTransactions.createdAt));

    const audits = await tx
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.tenantId, ctx.tenantId), eq(auditLog.targetType, "membership"), eq(auditLog.targetId, m.id)))
      .orderBy(asc(auditLog.createdAt));
    const staffIds = [...new Set(audits.filter((a) => a.actorType === "staff" && isUuid(a.actorId)).map((a) => a.actorId!))];
    const names = new Map<string, string>();
    if (staffIds.length) {
      const people = await tx
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(and(eq(users.tenantId, ctx.tenantId), inArray(users.id, staffIds)));
      for (const p of people) names.set(p.id, p.name);
    }

    const manage = can(ctx.role, "memberships.manage");
    const live = !!m.stripeSubscriptionId && LIVE.includes(m.status);
    const keyMode = stripeKeyMode();
    return {
      ...listItem(m, customer, plan.name, zone),
      planId: plan.id,
      memberPhone: customer.phone,
      currentPeriodStartLocal: m.currentPeriodStart ? dayLabel(m.currentPeriodStart, zone) : null,
      currentPeriodEndLocal: m.currentPeriodEnd ? dayLabel(m.currentPeriodEnd, zone) : null,
      lastPaymentError: m.lastPaymentError,
      payments: ledger.map((p) => transactionItem(p, customer, zone)),
      canManage: manage && live,
      canSimulate:
        provider.mode === "fake" && manage && live && !m.cancelAtPeriodEnd && ["active", "trialing", "past_due", "unpaid"].includes(m.status),
      stripeDashboardUrl:
        provider.mode === "stripe" && m.stripeSubscriptionId
          ? `https://dashboard.stripe.com/${keyMode === "test" ? "test/" : ""}subscriptions/${m.stripeSubscriptionId}`
          : null,
      history: audits.map((a) => ({ whenLocal: whenLabel(a.createdAt, zone), text: historyText(a, names, zone) })),
    };
  });
}

/** Teach the fake about a subscription created in another process (demo: company-web vs company-services). */
function rememberForFake(provider: PaymentProvider, t: TenantRow, m: MembershipRow): void {
  if (provider.mode !== "fake" || !m.stripeSubscriptionId) return;
  fakeRememberSubscription({
    subscriptionId: m.stripeSubscriptionId,
    accountId: t.stripeAccountId,
    customerId: m.stripeCustomerId,
    status: m.status === "pending" || m.status === "expired" ? "active" : m.status,
    priceId: null,
    currentPeriodStart: m.currentPeriodStart,
    currentPeriodEnd: m.currentPeriodEnd,
    cancelAtPeriodEnd: m.cancelAtPeriodEnd,
    canceledAt: m.canceledAt,
    endedAt: m.endedAt,
    latestInvoiceId: null,
    metadata: { tenant_id: t.id, membership_id: m.id, plan_id: m.planId },
  });
}

/** Apply the provider's answer to a staff action right away (snapshot-guarded) and audit it. */
async function applyStaffChange(
  ctx: StaffContext,
  membershipId: string,
  sub: SubscriptionInfo,
  observedAt: Date,
  audit: { action: string; data: Record<string, unknown> },
): Promise<MembershipRow | null> {
  return withTenant(ctx.tenantId, async (tx) => {
    // Status rows stay "system" (provider state); the staff row below records who acted.
    await applySubscriptionSnapshot(tx, ctx.tenantId, sub, observedAt, { sourceType: `tymo.${audit.action}`, flagAudit: false });
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: "staff",
      actorId: ctx.userId,
      action: audit.action,
      targetType: "membership",
      targetId: membershipId,
      data: audit.data,
    });
    const [m] = await tx
      .select()
      .from(memberships)
      .where(and(eq(memberships.tenantId, ctx.tenantId), eq(memberships.id, membershipId)))
      .limit(1);
    return m ?? null;
  });
}

/** Cancel at period end (default) or now. Requires memberships.manage (owner). */
export async function cancelMembership(
  ctx: StaffContext,
  membershipId: string,
  input: { when: "period_end" | "now" },
): Promise<FinanceActionResult> {
  if (!can(ctx.role, "memberships.manage")) return FORBIDDEN_MANAGE;
  if (!isUuid(membershipId)) return NOT_FOUND;
  const when = input?.when === "now" ? "now" : "period_end";
  const loaded = await withTenant(ctx.tenantId, async (tx) => {
    const row = await loadMembership(tx, ctx.tenantId, membershipId);
    return row ? { m: row.m, t: await tenantById(tx, ctx.tenantId) } : null;
  });
  if (!loaded) return NOT_FOUND;
  const { m, t } = loaded;
  if (!m.stripeSubscriptionId || !LIVE.includes(m.status)) {
    if (m.status === "canceled") return { ok: true, message: "This membership is already cancelled." };
    return { ok: false, error: "conflict", message: "This membership has no active subscription to cancel." };
  }
  if (when === "period_end" && m.cancelAtPeriodEnd) {
    const end = m.currentPeriodEnd ? ` on ${dayLabel(m.currentPeriodEnd, t.timeZone)}` : "";
    return { ok: true, message: `Already set to end${end}.` };
  }

  const provider = await getPaymentProvider();
  rememberForFake(provider, t, m);
  let sub: SubscriptionInfo;
  try {
    sub =
      when === "now"
        ? await provider.cancelSubscriptionNow({
            stripeAccountId: t.stripeAccountId,
            subscriptionId: m.stripeSubscriptionId,
            idempotencyKey: `membership-cancel-now-${m.id}-v${m.version}`,
          })
        : await provider.setCancelAtPeriodEnd({
            stripeAccountId: t.stripeAccountId,
            subscriptionId: m.stripeSubscriptionId,
            cancelAtPeriodEnd: true,
            idempotencyKey: `membership-cancel-end-${m.id}-v${m.version}`,
          });
  } catch (err) {
    console.error(`[memberships] cancel ${m.id} (${when}) failed: ${errorText(err)}`);
    return {
      ok: false,
      error: "payment_error",
      message: "Stripe couldn't cancel this membership. Try again, or cancel it in your Stripe Dashboard.",
    };
  }
  const after = await applyStaffChange(ctx, m.id, sub, new Date(), { action: "membership.cancel", data: { when } });
  if (when === "now") return { ok: true, message: "Membership cancelled. There are no more charges." };
  const end = after?.currentPeriodEnd ?? sub.currentPeriodEnd;
  return {
    ok: true,
    message: end ? `Membership ends ${dayLabel(end, t.timeZone)}. There are no more charges.` : "Membership ends at the end of this period.",
  };
}

/** Undo a pending cancel-at-period-end. Requires memberships.manage. */
export async function resumeMembership(ctx: StaffContext, membershipId: string): Promise<FinanceActionResult> {
  if (!can(ctx.role, "memberships.manage")) return FORBIDDEN_MANAGE;
  if (!isUuid(membershipId)) return NOT_FOUND;
  const loaded = await withTenant(ctx.tenantId, async (tx) => {
    const row = await loadMembership(tx, ctx.tenantId, membershipId);
    return row ? { m: row.m, t: await tenantById(tx, ctx.tenantId) } : null;
  });
  if (!loaded) return NOT_FOUND;
  const { m, t } = loaded;
  if (!m.stripeSubscriptionId || !LIVE.includes(m.status)) {
    return { ok: false, error: "conflict", message: "This membership has ended and can't be resumed. The member can sign up again." };
  }
  if (!m.cancelAtPeriodEnd) return { ok: true, message: "This membership is already set to renew." };

  const provider = await getPaymentProvider();
  rememberForFake(provider, t, m);
  let sub: SubscriptionInfo;
  try {
    sub = await provider.setCancelAtPeriodEnd({
      stripeAccountId: t.stripeAccountId,
      subscriptionId: m.stripeSubscriptionId,
      cancelAtPeriodEnd: false,
      idempotencyKey: `membership-resume-${m.id}-v${m.version}`,
    });
  } catch (err) {
    console.error(`[memberships] resume ${m.id} failed: ${errorText(err)}`);
    return { ok: false, error: "payment_error", message: "Stripe couldn't resume this membership. Try again in a moment." };
  }
  const after = await applyStaffChange(ctx, m.id, sub, new Date(), { action: "membership.resume", data: {} });
  const renews = after?.currentPeriodEnd ?? sub.currentPeriodEnd;
  return { ok: true, message: renews ? `Membership renews ${dayLabel(renews, t.timeZone)}.` : "Membership will keep renewing." };
}

/** Fake payments (demo) only: simulate the next renewal succeeding or failing. Requires memberships.manage. */
export async function simulateMembershipRenewal(
  ctx: StaffContext,
  membershipId: string,
  outcome: "paid" | "failed",
): Promise<FinanceActionResult> {
  if (!can(ctx.role, "memberships.manage")) return FORBIDDEN_MANAGE;
  const provider = await getPaymentProvider();
  if (provider.mode !== "fake") {
    return { ok: false, error: "unavailable", message: "Renewals can only be simulated in the demo." };
  }
  if (!isUuid(membershipId)) return NOT_FOUND;
  const result = outcome === "failed" ? "failed" : "paid";
  const loaded = await withTenant(ctx.tenantId, async (tx) => {
    const row = await loadMembership(tx, ctx.tenantId, membershipId);
    if (!row) return null;
    const t = await tenantById(tx, ctx.tenantId);
    // A past-due membership retries its open invoice (same PaymentIntent) instead of starting a new period.
    const [openPayment] = await tx
      .select({ pi: paymentTransactions.stripePaymentIntentId, invoiceId: paymentTransactions.stripeInvoiceId })
      .from(paymentTransactions)
      .where(
        and(
          eq(paymentTransactions.tenantId, ctx.tenantId),
          eq(paymentTransactions.membershipId, membershipId),
          eq(paymentTransactions.status, "failed"),
        ),
      )
      .orderBy(desc(paymentTransactions.occurredAt))
      .limit(1);
    return { m: row.m, t, openPayment: openPayment ?? null };
  });
  if (!loaded) return NOT_FOUND;
  const { m, t, openPayment } = loaded;
  if (!m.stripeSubscriptionId || !["active", "trialing", "past_due", "unpaid"].includes(m.status)) {
    return { ok: false, error: "conflict", message: "Only a current membership can renew." };
  }
  if (m.cancelAtPeriodEnd) {
    return { ok: false, error: "conflict", message: "This membership is set to cancel, so it won't renew." };
  }
  if (!t.stripeAccountId) {
    return { ok: false, error: "unavailable", message: "Connect payments for this facility first." };
  }
  const pastDue = m.status === "past_due" || m.status === "unpaid";
  const events = fakeRenew({
    accountId: t.stripeAccountId,
    subscriptionId: m.stripeSubscriptionId,
    customerId: m.stripeCustomerId,
    priceCents: m.priceCents,
    currency: m.currency,
    interval: m.interval,
    intervalCount: m.intervalCount,
    feePercent: tymoFeePercent(t),
    outcome: result,
    currentPeriodEnd: m.currentPeriodEnd ?? new Date(),
    ...(pastDue
      ? { retry: { invoiceId: openPayment?.invoiceId ?? null, paymentIntentId: openPayment?.pi ?? null, currentPeriodStart: m.currentPeriodStart } }
      : {}),
  });
  try {
    await applyPaymentEvents(events);
  } catch (err) {
    console.error(`[memberships] simulated renewal for ${m.id} failed to apply: ${errorText(err)}`);
    return { ok: false, error: "payment_error", message: "The demo renewal couldn't be recorded. Try again." };
  }
  const after = await withTenant(ctx.tenantId, async (tx) => {
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: "staff",
      actorId: ctx.userId,
      action: "membership.renewal_simulated",
      targetType: "membership",
      targetId: m.id,
      data: { outcome: result, retry: pastDue },
    });
    const [row] = await tx
      .select()
      .from(memberships)
      .where(and(eq(memberships.tenantId, ctx.tenantId), eq(memberships.id, m.id)))
      .limit(1);
    return row ?? null;
  });
  if (after && (after.status === "active" || after.status === "trialing")) {
    const next = after.currentPeriodEnd ? ` Next renewal ${dayLabel(after.currentPeriodEnd, t.timeZone)}.` : "";
    return { ok: true, message: `Renewal paid.${next}` };
  }
  return { ok: true, message: "Renewal failed. The membership is past due until the card is updated." };
}

// --------------------------------------------------------------- public

/** Plans a facility sells, or null when the facility doesn't exist. */
export async function listPublicPlans(slug: string): Promise<{ facility: FacilityPublic; plans: PublicPlan[] } | null> {
  const t = await tenantBySlug(slug);
  if (!t) return null;
  const rows = await withTenant(t.id, (tx) =>
    tx
      .select()
      .from(membershipPlans)
      .where(and(eq(membershipPlans.tenantId, t.id), eq(membershipPlans.active, true), isNull(membershipPlans.archivedAt)))
      .orderBy(asc(membershipPlans.sortOrder), asc(membershipPlans.createdAt)),
  );
  return {
    facility: toFacilityPublic(t),
    plans: rows.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      priceCents: p.priceCents,
      currency: p.currency,
      interval: p.interval,
      intervalCount: p.intervalCount,
      priceLabel: planPriceLabel(p.priceCents, p.currency, p.interval, p.intervalCount),
    })),
  };
}

const RATE_LIMITED: StartMembershipResult = {
  ok: false,
  error: "rate_limited",
  message: "Too many tries. Please wait a few minutes and try again.",
};

/**
 * Validate the member's details, create a pending membership and a hosted
 * checkout on the facility's account; returns the URL to redirect to.
 * `clientKey` identifies the caller for rate limiting (e.g. "ip:203.0.113.9").
 */
export async function startMembershipCheckout(
  slug: string,
  input: StartMembershipInput,
  opts: { clientKey: string },
): Promise<StartMembershipResult> {
  const limited = await rateLimit(`membership-checkout:${opts?.clientKey || "unknown"}`, { limit: 5, windowSeconds: 600 });
  if (!limited.ok) return RATE_LIMITED;

  const t = await tenantBySlug(slug);
  if (!t) return { ok: false, error: "not_found", message: "We couldn't find that facility." };

  const fieldErrors: NonNullable<Extract<StartMembershipResult, { ok: false }>["fieldErrors"]> = {};
  const name = String(input?.name ?? "").trim().slice(0, 120);
  const email = normalizeEmail(String(input?.email ?? ""));
  const rawPhone = String(input?.phone ?? "").trim();
  const phoneDigits = rawPhone.replace(/\D/g, "");
  if (!name) fieldErrors.name = "Enter your name.";
  if (!isEmail(email) || email.length > 254) fieldErrors.email = "Enter an email address, like name@example.com.";
  if (phoneDigits.length < 10 || phoneDigits.length > 15) fieldErrors.phone = "Enter a phone number with area code.";
  if (input?.acceptTerms !== true) fieldErrors.acceptTerms = "Check the box to accept the membership terms.";
  if (!isUuid(input?.planId)) fieldErrors.planId = "Choose a plan.";
  if (Object.keys(fieldErrors).length) {
    return { ok: false, error: "invalid", message: "Check the highlighted fields.", fieldErrors };
  }
  const perEmail = await rateLimit(`membership-checkout:email:${email}`, { limit: 5, windowSeconds: 600 });
  if (!perEmail.ok) return RATE_LIMITED;

  const provider = await getPaymentProvider();
  if (!canTakePayments(t, provider)) {
    return { ok: false, error: "not_available", message: "Memberships aren't open online yet." };
  }
  const phone = normalizePhone(rawPhone) ?? rawPhone.slice(0, 40);
  const now = new Date();

  const created = await withTenant(t.id, async (tx) => {
    const [plan] = await tx
      .select()
      .from(membershipPlans)
      .where(and(eq(membershipPlans.tenantId, t.id), eq(membershipPlans.id, input.planId)))
      .limit(1);
    if (!plan || !plan.active || plan.archivedAt) return { error: "plan" as const };
    const [dup] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .innerJoin(customers, and(eq(customers.id, memberships.customerId), eq(customers.tenantId, memberships.tenantId)))
      .where(
        and(
          eq(memberships.tenantId, t.id),
          eq(memberships.planId, plan.id),
          eq(customers.email, email),
          inArray(memberships.status, CURRENT),
        ),
      )
      .limit(1);
    if (dup) return { error: "duplicate" as const };

    const [existing] = await tx
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.tenantId, t.id), eq(customers.email, email)))
      .limit(1);
    let customerId: string;
    if (existing) {
      customerId = existing.id;
      await tx.update(customers).set({ name, phone }).where(and(eq(customers.tenantId, t.id), eq(customers.id, existing.id)));
    } else {
      const [c] = await tx.insert(customers).values({ tenantId: t.id, name, email, phone, createdAt: now }).returning({ id: customers.id });
      customerId = c.id;
    }
    const [m] = await tx
      .insert(memberships)
      .values({
        tenantId: t.id,
        planId: plan.id,
        customerId,
        status: "pending",
        publicToken: randomToken(),
        priceCents: plan.priceCents,
        currency: plan.currency,
        interval: plan.interval,
        intervalCount: plan.intervalCount,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await writeAudit(tx, {
      tenantId: t.id,
      actorType: "customer",
      actorId: customerId,
      action: "membership.create",
      targetType: "membership",
      targetId: m.id,
      data: { planId: plan.id, priceCents: plan.priceCents, currency: plan.currency },
      at: now,
    });
    return { plan, membership: m };
  });
  if ("error" in created) {
    if (created.error === "plan") {
      return { ok: false, error: "not_found", message: "That plan isn't available.", fieldErrors: { planId: "That plan isn't available." } };
    }
    return {
      ok: false,
      error: "invalid",
      message: "You already have this membership. Use the link in your confirmation email to manage it.",
      fieldErrors: { email: "This email already has this membership." },
    };
  }

  const { plan, membership } = created;
  try {
    const priceId = await ensurePlanPrice(provider, t, plan);
    const session = await provider.createSubscriptionCheckout({
      stripeAccountId: t.stripeAccountId,
      priceId,
      applicationFeePercent: tymoFeePercent(t),
      customerEmail: email,
      successUrl: `${memberPageUrl(t.slug, membership.publicToken)}?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: membershipsCanceledUrl(t.slug),
      metadata: { tenant_id: t.id, membership_id: membership.id, plan_id: plan.id },
      clientReferenceId: membership.id,
      idempotencyKey: `membership-checkout-${membership.id}`,
    });
    await withTenant(t.id, (tx) =>
      tx
        .update(memberships)
        .set({ stripeCheckoutSessionId: session.sessionId, updatedAt: new Date() })
        .where(and(eq(memberships.tenantId, t.id), eq(memberships.id, membership.id))),
    );
    return { ok: true, url: session.url, membershipToken: membership.publicToken };
  } catch (err) {
    console.error(`[memberships] checkout for ${membership.id} failed: ${errorText(err)}`);
    // Never opened: close it so it doesn't sit in the staff list as waiting.
    await withTenant(t.id, (tx) =>
      tx
        .update(memberships)
        .set({ status: "expired", updatedAt: new Date(), version: membership.version + 1 })
        .where(and(eq(memberships.tenantId, t.id), eq(memberships.id, membership.id), eq(memberships.status, "pending"))),
    ).catch(() => undefined);
    return { ok: false, error: "payment_error", message: "We couldn't start checkout. Please try again in a moment." };
  }
}

/** Re-read a returning checkout from the provider and apply it (no stripe_events row; snapshot-guarded). */
async function confirmFromProvider(t: TenantRow, sessionId: string): Promise<void> {
  const provider = await getPaymentProvider();
  let session;
  let sub: SubscriptionInfo | null = null;
  try {
    session = await provider.getCheckoutSession({ stripeAccountId: t.stripeAccountId, sessionId });
    if (session.status === "complete" && session.subscriptionId) {
      sub = await provider.getSubscription({ stripeAccountId: t.stripeAccountId, subscriptionId: session.subscriptionId });
    }
  } catch (err) {
    console.warn(`[memberships] re-read checkout ${sessionId} failed: ${errorText(err)}`);
    return;
  }
  const observedAt = new Date();
  await withSystem(async (tx) => {
    await applyCheckoutSnapshot(tx, t.id, session, { sourceType: "tymo.checkout_return" });
    if (sub) await applySubscriptionSnapshot(tx, t.id, sub, observedAt, { sourceType: "tymo.checkout_return" });
  });
}

function publicView(
  t: TenantRow,
  m: MembershipRow,
  plan: PlanRow,
  c: CustomerRow,
): PublicMembershipView {
  const zone = t.timeZone;
  const price = formatMoney(m.priceCents, m.currency);
  const renews = renewsAt(m);
  const ends = endsAt(m);
  let statusLabel: string;
  let statusTone: Tone;
  let headline: string;
  let detail: string;
  switch (m.status) {
    case "pending":
      statusLabel = "Confirming payment";
      statusTone = "waiting";
      headline = "Confirming your payment.";
      detail = "This usually takes a few seconds. This page updates when it's done.";
      break;
    case "active":
    case "trialing":
      if (m.cancelAtPeriodEnd && m.currentPeriodEnd) {
        statusLabel = `Cancels ${dayLabel(m.currentPeriodEnd, zone)}`;
        statusTone = "waiting";
        headline = "You're a member.";
        detail = `Your membership ends ${dayLabel(m.currentPeriodEnd, zone)}. You won't be charged again.`;
      } else {
        statusLabel = "Active";
        statusTone = "good";
        headline = "You're a member.";
        detail = renews ? `Renews ${dayLabel(renews, zone)} for ${price}.` : `${plan.name} is active.`;
      }
      break;
    case "past_due":
    case "unpaid":
      statusLabel = "Payment failed";
      statusTone = "bad";
      headline = "Your last payment didn't go through.";
      detail = "Update your card to keep your membership.";
      break;
    case "incomplete":
      statusLabel = "Waiting for payment";
      statusTone = "waiting";
      headline = "Your payment isn't finished.";
      detail = "Your bank may need you to confirm it. Nothing is active until it's paid.";
      break;
    case "canceled":
      statusLabel = "Cancelled";
      statusTone = "neutral";
      headline = "Your membership has ended.";
      detail = ends ? `It ended ${dayLabel(ends, zone)}. You won't be charged again.` : "You won't be charged again.";
      break;
    case "paused":
      statusLabel = "Paused";
      statusTone = "neutral";
      headline = "Your membership is paused.";
      detail = "Contact the front desk to restart it.";
      break;
    default:
      statusLabel = "Checkout expired";
      statusTone = "neutral";
      headline = "This checkout expired.";
      detail = "Nothing was charged. You can start again from the membership page.";
  }
  return {
    facility: { name: t.name, slug: t.slug, contactPhone: t.contactPhone, contactEmail: t.contactEmail },
    status: m.status,
    statusLabel,
    statusTone,
    headline,
    detail,
    planName: plan.name,
    priceLabel: planPriceLabel(m.priceCents, m.currency, m.interval, m.intervalCount),
    memberName: c.name,
    memberEmail: c.email,
    renewsLocal: renews ? dayLabel(renews, zone) : null,
    endsLocal: ends ? dayLabel(ends, zone) : null,
    cancelAtPeriodEnd: m.cancelAtPeriodEnd,
    confirming: m.status === "pending",
    canManageBilling: !!m.stripeCustomerId && !["pending", "expired", "incomplete_expired"].includes(m.status),
    needsPaymentUpdate: m.status === "past_due" || m.status === "unpaid",
  };
}

/**
 * The member's private page. When `checkoutSessionId` is given (return from
 * checkout) and the membership is still pending, the server re-reads that
 * session from the provider before answering.
 */
export async function getPublicMembership(
  slug: string,
  token: string,
  opts: { checkoutSessionId?: string } = {},
): Promise<PublicMembershipView | null> {
  if (!looksLikePublicToken(token)) return null;
  const t = await tenantBySlug(slug);
  if (!t) return null;
  let row = await withTenant(t.id, (tx) => loadMembershipByToken(tx, t.id, token));
  if (!row) return null;
  const sessionId = opts?.checkoutSessionId;
  if (row.m.status === "pending" && looksLikeSessionId(sessionId) && sessionId === row.m.stripeCheckoutSessionId) {
    await confirmFromProvider(t, sessionId);
    row = (await withTenant(t.id, (tx) => loadMembershipByToken(tx, t.id, token))) ?? row;
  }
  return publicView(t, row.m, row.plan, row.customer);
}

/** Hosted billing portal link (update card, invoices, cancel at period end). */
export async function createMembershipPortalUrl(
  slug: string,
  token: string,
): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
  if (!looksLikePublicToken(token)) return { ok: false, message: "We couldn't find that membership." };
  const t = await tenantBySlug(slug);
  if (!t) return { ok: false, message: "We couldn't find that membership." };
  const row = await withTenant(t.id, (tx) => loadMembershipByToken(tx, t.id, token));
  if (!row) return { ok: false, message: "We couldn't find that membership." };
  const { m } = row;
  if (!m.stripeCustomerId) return { ok: false, message: "Billing isn't set up for this membership yet." };
  const limited = await rateLimit(`membership-portal:${m.id}`, { limit: 10, windowSeconds: 600 });
  if (!limited.ok) return { ok: false, message: "Too many tries. Please wait a few minutes and try again." };

  const returnUrl = memberPageUrl(t.slug, token);
  const provider = await getPaymentProvider();
  if (provider.mode === "fake") return { ok: true, url: `${returnUrl}?portal=demo` };
  try {
    const { configurationId } = await provider.ensurePortalConfiguration({
      stripeAccountId: t.stripeAccountId,
      existingId: t.stripePortalConfigurationId,
      businessName: t.name,
      returnUrl,
    });
    if (configurationId !== t.stripePortalConfigurationId) {
      await withSystem((tx) => tx.update(tenants).set({ stripePortalConfigurationId: configurationId }).where(eq(tenants.id, t.id)));
    }
    const { url } = await provider.createPortalSession({
      stripeAccountId: t.stripeAccountId,
      customerId: m.stripeCustomerId,
      returnUrl,
      configurationId,
    });
    return { ok: true, url };
  } catch (err) {
    console.error(`[memberships] portal for ${m.id} failed: ${errorText(err)}`);
    return { ok: false, message: "We couldn't open billing right now. Please try again in a moment." };
  }
}

/** Membership, facility and plan behind a fake checkout session (system lookup by the globally unique session id). */
/** The facility slug a fake checkout session belongs to, or null (company API tenant check). */
export async function fakeCheckoutTenantSlug(sessionId: string): Promise<string | null> {
  if (!looksLikeSessionId(sessionId)) return null;
  return (await membershipBySession(sessionId))?.t.slug ?? null;
}

async function membershipBySession(sessionId: string) {
  return withSystem(async (tx) => {
    const [row] = await tx
      .select({ m: memberships, t: tenants, plan: membershipPlans, customer: customers })
      .from(memberships)
      .innerJoin(tenants, eq(tenants.id, memberships.tenantId))
      .innerJoin(membershipPlans, and(eq(membershipPlans.id, memberships.planId), eq(membershipPlans.tenantId, memberships.tenantId)))
      .innerJoin(customers, and(eq(customers.id, memberships.customerId), eq(customers.tenantId, memberships.tenantId)))
      .where(eq(memberships.stripeCheckoutSessionId, sessionId))
      .limit(1);
    return row ?? null;
  });
}

/** Fake payments only: the fake hosted checkout page's data. */
export async function getFakeCheckout(sessionId: string): Promise<FakeCheckoutView | null> {
  const provider = await getPaymentProvider();
  if (provider.mode !== "fake" || !looksLikeSessionId(sessionId)) return null;
  const row = await membershipBySession(sessionId);
  if (!row || row.m.status === "expired" || row.m.status === "incomplete_expired") return null;
  return {
    sessionId,
    facilityName: row.t.name,
    planName: row.plan.name,
    priceLabel: planPriceLabel(row.m.priceCents, row.m.currency, row.m.interval, row.m.intervalCount),
    email: row.customer.email,
    cancelUrl: membershipsCanceledUrl(row.t.slug),
  };
}

/**
 * Fake payments only: pay the fake checkout with a test card number.
 * 4242… succeeds, 4000 0000 0000 0002 declines, 4000 0027 6000 3184 needs
 * authentication (pass authenticated: true to complete it), 4000 0000 0000
 * 0341 succeeds now but its renewals fail.
 */
export async function completeFakeCheckout(
  sessionId: string,
  input: { cardNumber: string; authenticated?: boolean },
): Promise<{ ok: true; redirectUrl: string } | { ok: false; message: string; needsAction?: boolean }> {
  const provider = await getPaymentProvider();
  if (provider.mode !== "fake" || !looksLikeSessionId(sessionId)) return { ok: false, message: "This checkout isn't available." };
  const limited = await rateLimit(`fake-checkout:${sessionId}`, { limit: 20, windowSeconds: 600 });
  if (!limited.ok) return { ok: false, message: "Too many tries. Please wait a few minutes and try again." };

  const row = await membershipBySession(sessionId);
  if (!row) return { ok: false, message: "This checkout has expired. Start again from the membership page." };
  const { m, t, plan, customer } = row;
  const successUrl = `${memberPageUrl(t.slug, m.publicToken)}?session_id=${sessionId}`;
  const cancelUrl = membershipsCanceledUrl(t.slug);
  if (m.status !== "pending") {
    if (m.status === "expired" || m.status === "incomplete_expired") {
      return { ok: false, message: "This checkout has expired. Start again from the membership page." };
    }
    return { ok: true, redirectUrl: successUrl };
  }

  const result = fakeCompleteCheckout(sessionId, {
    cardNumber: String(input?.cardNumber ?? ""),
    authenticated: input?.authenticated === true,
    hint: {
      accountId: t.stripeAccountId,
      priceId: plan.stripePriceId,
      priceCents: m.priceCents,
      currency: m.currency,
      interval: m.interval,
      intervalCount: m.intervalCount,
      applicationFeePercent: tymoFeePercent(t),
      customerEmail: customer.email,
      successUrl,
      cancelUrl,
      clientReferenceId: m.id,
      metadata: { tenant_id: t.id, membership_id: m.id, plan_id: plan.id },
    },
  });
  if (!result.ok) {
    if (result.needsAction) return { ok: false, needsAction: true, message: "Your bank needs you to confirm this payment." };
    return { ok: false, message: result.declineMessage ?? "Your card was declined. Try another card." };
  }
  try {
    await applyPaymentEvents(result.events);
  } catch (err) {
    // The member page reads the database; whatever applied is kept and the rest is logged.
    console.error(`[memberships] fake checkout ${sessionId} events failed to apply: ${errorText(err)}`);
  }
  return { ok: true, redirectUrl: result.session.successUrl || successUrl };
}

// ---------------------------------------------------------------- sweep

/**
 * Minute sweep for one tenant (called from jobs.ts runSweep): expire
 * pending memberships whose checkout was abandoned (older than 24 h), and
 * in Stripe mode re-read subscriptions that look stale. Never throws.
 */
export async function sweepMemberships(tenantId: string, now: Date): Promise<{ expired: number }> {
  let expired = 0;
  try {
    expired = await withTenant(tenantId, async (tx) => {
      const rows = await tx
        .update(memberships)
        .set({ status: "expired", updatedAt: now, version: sql`${memberships.version} + 1` })
        .where(
          and(
            eq(memberships.tenantId, tenantId),
            eq(memberships.status, "pending"),
            lt(memberships.createdAt, new Date(now.getTime() - PENDING_TTL_MS)),
          ),
        )
        .returning({ id: memberships.id });
      for (const r of rows) {
        await writeAudit(tx, {
          tenantId,
          actorType: "system",
          action: "membership.status",
          targetType: "membership",
          targetId: r.id,
          data: { from: "pending", to: "expired", source: "sweep" },
          at: now,
        });
      }
      return rows.length;
    });
  } catch (err) {
    console.error(`[memberships] sweep expire for ${tenantId} failed: ${errorText(err)}`);
  }
  try {
    await refreshStale(tenantId, now);
  } catch (err) {
    console.error(`[memberships] sweep refresh for ${tenantId} failed: ${errorText(err)}`);
  }
  return { expired };
}

/** Stripe mode: re-read a few memberships whose webhooks look missed (bounded per sweep). */
async function refreshStale(tenantId: string, now: Date): Promise<void> {
  const provider = await getPaymentProvider();
  if (provider.mode !== "stripe") return;
  const { t, pending, stale } = await withTenant(tenantId, async (tx) => {
    const t = await tenantById(tx, tenantId);
    const pending = await tx
      .select({ id: memberships.id, sessionId: memberships.stripeCheckoutSessionId })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, tenantId),
          eq(memberships.status, "pending"),
          lt(memberships.createdAt, new Date(now.getTime() - 15 * MINUTE)),
        ),
      )
      .orderBy(asc(memberships.updatedAt))
      .limit(3);
    // Renewal due over two hours ago but no snapshot since the period ended.
    const stale = await tx
      .select({ id: memberships.id, subscriptionId: memberships.stripeSubscriptionId })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, tenantId),
          inArray(memberships.status, ["active", "trialing", "past_due"]),
          lt(memberships.currentPeriodEnd, new Date(now.getTime() - 2 * HOUR)),
          sql`(${memberships.stripeSyncedAt} is null or ${memberships.stripeSyncedAt} < ${memberships.currentPeriodEnd})`,
        ),
      )
      .orderBy(asc(memberships.currentPeriodEnd))
      .limit(3);
    return { t, pending, stale };
  });
  if (!t.stripeAccountId) return;
  for (const p of pending) {
    if (p.sessionId) await confirmFromProvider(t, p.sessionId);
    // Rotate: the next sweep looks at other open checkouts first.
    await withTenant(tenantId, (tx) =>
      tx
        .update(memberships)
        .set({ updatedAt: new Date() })
        .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, p.id), eq(memberships.status, "pending"))),
    );
  }
  for (const s of stale) {
    if (!s.subscriptionId) continue;
    try {
      const sub = await provider.getSubscription({ stripeAccountId: t.stripeAccountId, subscriptionId: s.subscriptionId });
      const observedAt = new Date();
      await withSystem((tx) => applySubscriptionSnapshot(tx, tenantId, sub, observedAt, { sourceType: "tymo.sweep" }));
    } catch (err) {
      console.warn(`[memberships] sweep re-read ${s.subscriptionId} failed: ${errorText(err)}`);
    }
  }
}
