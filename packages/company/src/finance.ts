import "server-only";
import { and, asc, desc, eq, gt, gte, ilike, inArray, isNotNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { env, stripeKeyMode } from "@tymo/shared/env";
import { formatCard } from "@tymo/shared/format";
import { formatMoney, minorToDecimalString, monthlyEquivalentMinor, normalizeCurrency } from "@tymo/shared/money";
import type {
  ConnectStatusView,
  DisputeListItem,
  FinanceActionResult,
  FinancePeriodInput,
  FinancePeriodPreset,
  FinanceSummary,
  PayoutListItem,
  RefundInput,
  RefundListItem,
  RenewalItem,
  Tone,
  TransactionDetail,
  TransactionFilters,
  TransactionListItem,
  TransactionPage,
} from "@tymo/shared/payments";
import type { StaffContext } from "@tymo/shared/types";
import { withTenant, type Tx } from "@tymo/db";
import {
  auditLog,
  bookings,
  customers,
  membershipPlans,
  memberships,
  paymentDisputes,
  paymentRefunds,
  paymentTransactions,
  payouts,
  users,
} from "@tymo/db/schema";
import { can, PermissionError, type FinancialPermission } from "@tymo/platform/auth/permissions";
import { getPaymentProvider } from "@tymo/platform/payments";
import { estimatedStripeFeeCents, resolveFeeBps } from "@tymo/platform/payments/fees";
import { recordRefund } from "@tymo/platform/payments/ledger";
import { reconcileTenant } from "@tymo/platform/payments/reconcile";
import { rateLimit } from "@tymo/platform/security/rate-limit";
import { writeAudit } from "./core/audit";
import { isUuid } from "./core/rules";
import { addDays, dt, isValidDate, localDate, startOfLocalDate, zoneLabel } from "./core/time";
import { logPaymentError, refundMetadata, tenantById, type TenantRow } from "./internal";

/**
 * Facility finance API for the staff app. Every function runs inside
 * withTenant(ctx.tenantId) and checks financial permissions server-side
 * with can() from @tymo/platform/auth/permissions: finance.view (owner) for
 * reads, finance.export, finance.refund_partial (refunds outside a booking
 * cancel), finance.reconcile. Reads throw PermissionError when the role
 * lacks the permission; actions return { ok: false, error: "forbidden" }.
 * Money is integer minor units in the facility currency.
 */

type TxRow = typeof paymentTransactions.$inferSelect;

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const CSV_ROW_CAP = 10_000;
const DAY_MS = 24 * 3600 * 1000;

export const BOOKING_REFUND_NOTE = "Refund a booking by cancelling it from its booking page.";

/** Stripe dispute statuses that still need the facility (or Stripe) to act. */
export const OPEN_DISPUTE_STATUSES = ["warning_needs_response", "needs_response", "warning_under_review", "under_review"] as const;
const isOpenDispute = (s: string | null | undefined) => !!s && (OPEN_DISPUTE_STATUSES as readonly string[]).includes(s);

function requirePermission(ctx: StaffContext, permission: FinancialPermission): void {
  if (!ctx || !can(ctx.role, permission)) throw new PermissionError(permission);
}

const forbidden = (message: string): FinanceActionResult => ({ ok: false, error: "forbidden", message });
const invalid = (message: string): FinanceActionResult => ({ ok: false, error: "invalid", message });

// ------------------------------------------------------------------ words

/** Status in words for a ledger row (shared/payments.ts TransactionListItem.statusLabel). */
export function transactionStatus(
  r: Pick<TxRow, "status" | "amountCapturedCents" | "amountRefundedCents" | "disputeStatus">,
): { label: string; tone: Tone } {
  switch (r.status) {
    case "succeeded":
      if (isOpenDispute(r.disputeStatus) || r.disputeStatus === "lost") return { label: "Disputed", tone: "bad" };
      if (r.amountCapturedCents > 0 && r.amountRefundedCents >= r.amountCapturedCents) return { label: "Refunded", tone: "neutral" };
      if (r.amountRefundedCents > 0) return { label: "Partly refunded", tone: "neutral" };
      return { label: "Paid", tone: "good" };
    case "authorized":
      return { label: "Held", tone: "waiting" };
    case "pending":
    case "requires_action":
      return { label: "Pending", tone: "waiting" };
    case "failed":
      return { label: "Failed", tone: "bad" };
    case "canceled":
      return { label: "Released", tone: "neutral" };
  }
}

function refundStatus(status: string): { label: string; tone: Tone } {
  switch (status) {
    case "succeeded":
      return { label: "Refunded", tone: "neutral" };
    case "pending":
    case "requires_action":
      return { label: "Pending", tone: "waiting" };
    case "failed":
      return { label: "Failed", tone: "bad" };
    default:
      return { label: "Canceled", tone: "neutral" };
  }
}

function payoutStatus(status: string): { label: string; tone: Tone } {
  switch (status) {
    case "paid":
      return { label: "Paid", tone: "good" };
    case "in_transit":
      return { label: "In transit", tone: "waiting" };
    case "pending":
      return { label: "Pending", tone: "waiting" };
    case "failed":
      return { label: "Failed", tone: "bad" };
    default:
      return { label: "Canceled", tone: "neutral" };
  }
}

function disputeStatus(status: string): { label: string; tone: Tone } {
  switch (status) {
    case "warning_needs_response":
    case "needs_response":
      return { label: "Needs response", tone: "bad" };
    case "warning_under_review":
    case "under_review":
      return { label: "Under review", tone: "waiting" };
    case "won":
      return { label: "Won", tone: "good" };
    case "lost":
      return { label: "Lost", tone: "bad" };
    case "prevented":
      return { label: "Prevented", tone: "good" };
    case "warning_closed":
      return { label: "Closed", tone: "neutral" };
    default:
      return { label: humanize(status), tone: "neutral" };
  }
}

const DISPUTE_REASONS: Record<string, string> = {
  fraudulent: "Fraudulent",
  product_not_received: "Product not received",
  product_unacceptable: "Product unacceptable",
  duplicate: "Duplicate charge",
  subscription_canceled: "Subscription canceled",
  credit_not_processed: "Refund not processed",
  unrecognized: "Unrecognized charge",
  general: "General",
  bank_cannot_process: "Bank can't process",
  customer_initiated: "Customer initiated",
  debit_not_authorized: "Debit not authorized",
  incorrect_account_details: "Incorrect account details",
  insufficient_funds: "Insufficient funds",
  check_returned: "Check returned",
  noncompliant: "Noncompliant",
};

function humanize(s: string | null | undefined): string {
  if (!s) return "Other";
  const words = s.replace(/[_.]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "Other";
}

/** Stripe requirement ids (v1 names) in words. */
const REQUIREMENT_WORDS: [RegExp, string][] = [
  [/^external_account$/, "Bank account for payouts"],
  [/^tos_acceptance\./, "Accept Stripe's terms of service"],
  [/^business_profile\.url$/, "Business website"],
  [/^business_profile\.mcc$/, "Business category"],
  [/^business_profile\.product_description$/, "Description of what you sell"],
  [/^business_profile\.support_phone$/, "Customer support phone"],
  [/^business_type$/, "Business type"],
  [/^company\.tax_id$/, "Business tax ID"],
  [/^company\.name$/, "Business name"],
  [/^company\.address\./, "Business address"],
  [/^company\.phone$/, "Business phone"],
  [/^company\.(owners|directors|executives)_provided$/, "Business owners and leaders"],
  [/^company\.verification\.document/, "Business verification document"],
  [/^(individual|representative|person_[^.]+)\.(first_name|last_name)$/, "Owner's name"],
  [/^(individual|representative|person_[^.]+)\.dob\./, "Owner's date of birth"],
  [/^(individual|representative|person_[^.]+)\.ssn_last_4$/, "Owner's SSN (last 4 digits)"],
  [/^(individual|representative|person_[^.]+)\.id_number$/, "Owner's ID number"],
  [/^(individual|representative|person_[^.]+)\.address\./, "Owner's home address"],
  [/^(individual|representative|person_[^.]+)\.email$/, "Owner's email"],
  [/^(individual|representative|person_[^.]+)\.phone$/, "Owner's phone"],
  [/^(individual|representative|person_[^.]+)\.relationship\./, "Owner's job title"],
  [/^(individual|representative|person_[^.]+)\.verification\./, "Owner's ID document"],
];

export function requirementWords(ids: string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    const hit = REQUIREMENT_WORDS.find(([re]) => re.test(id));
    const word = hit ? hit[1] : "Other details in Stripe";
    if (!out.includes(word)) out.push(word);
  }
  return out;
}

function disabledReasonWords(reason: string | null): string | null {
  if (!reason) return null;
  if (reason === "requirements.past_due") return "Stripe needs more information before payments can continue.";
  if (reason === "requirements.pending_verification") return "Stripe is checking the details you sent.";
  if (reason === "under_review") return "Stripe is reviewing the account.";
  if (reason === "action_required.requested_capabilities") return "Stripe needs you to confirm card payments in the Dashboard.";
  if (reason === "platform_paused") return "Payments are paused by Tymo. Contact Tymo support.";
  if (reason.startsWith("rejected.") || reason === "listed") return "Stripe closed this account. Contact Stripe support.";
  return "Stripe paused this account. Check the Stripe Dashboard.";
}

/** "2% per payment", "2% + $0.30 per payment", "No Tymo fee". */
export function feeLabel(bps: number, fixedCents: number, currency: string): string {
  const pct = bps > 0 ? `${Number((bps / 100).toFixed(2))}%` : "";
  const fixed = fixedCents > 0 ? formatMoney(fixedCents, currency) : "";
  if (!pct && !fixed) return "No Tymo fee";
  return `${[pct, fixed].filter(Boolean).join(" + ")} per payment`;
}

/** The facility's own Stripe Dashboard (direct charges live on its account); null in fake mode. */
function dashboardBase(mode: "stripe" | "fake"): string | null {
  if (mode !== "stripe") return null;
  return stripeKeyMode() === "test" ? "https://dashboard.stripe.com/test" : "https://dashboard.stripe.com";
}

const monthDay = (at: Date, zone: string) => dt(at, zone).toFormat("LLL d");
const monthDayTime = (at: Date, zone: string) => dt(at, zone).toFormat("LLL d, h:mm a");

// ------------------------------------------------------------------ periods

interface ResolvedPeriod {
  preset: FinancePeriodPreset;
  from: string;
  to: string;
  label: string;
  start: Date;
  /** Exclusive. */
  end: Date;
}

export function resolvePeriod(input: FinancePeriodInput | undefined, zone: string, now: Date): ResolvedPeriod {
  const today = localDate(now, zone);
  const todayDt = startOfLocalDate(today, zone);
  const preset: FinancePeriodPreset = input?.preset ?? "this_month";
  let from: string;
  let to: string;
  let label: string;
  let resolved: FinancePeriodPreset = preset;
  const monthOf = (d: typeof todayDt) => ({
    from: d.startOf("month").toISODate()!,
    to: d.endOf("month").toISODate()!,
    label: d.toFormat("LLLL yyyy"),
  });
  switch (preset) {
    case "last_month":
      ({ from, to, label } = monthOf(todayDt.minus({ months: 1 })));
      break;
    case "last_30_days":
      from = addDays(today, -29);
      to = today;
      label = "Last 30 days";
      break;
    case "this_year":
      from = `${todayDt.year}-01-01`;
      to = `${todayDt.year}-12-31`;
      label = String(todayDt.year);
      break;
    case "custom": {
      const a = input?.from ?? "";
      const b = input?.to ?? "";
      if (isValidDate(a) && isValidDate(b)) {
        [from, to] = a <= b ? [a, b] : [b, a];
        const f = startOfLocalDate(from, zone);
        const t = startOfLocalDate(to, zone);
        label = f.year === t.year ? `${f.toFormat("LLL d")} – ${t.toFormat("LLL d, yyyy")}` : `${f.toFormat("LLL d, yyyy")} – ${t.toFormat("LLL d, yyyy")}`;
        break;
      }
      resolved = "this_month";
      ({ from, to, label } = monthOf(todayDt));
      break;
    }
    default:
      resolved = "this_month";
      ({ from, to, label } = monthOf(todayDt));
  }
  return {
    preset: resolved,
    from,
    to,
    label,
    start: startOfLocalDate(from, zone).toJSDate(),
    end: startOfLocalDate(addDays(to, 1), zone).toJSDate(),
  };
}

// ------------------------------------------------------------------ ledger queries

/** Customer of a ledger row: its own customer_id, else its membership's member. */
const customerJoin = eq(customers.id, sql`coalesce(${paymentTransactions.customerId}, ${memberships.customerId})`);

function escapeLike(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function transactionConditions(tenantId: string, filters: TransactionFilters, zone: string): SQL[] {
  const conds: SQL[] = [eq(paymentTransactions.tenantId, tenantId)];
  if (filters.kind === "booking" || filters.kind === "membership") conds.push(eq(paymentTransactions.kind, filters.kind));
  switch (filters.status) {
    case "succeeded":
      conds.push(eq(paymentTransactions.status, "succeeded"), lt(paymentTransactions.amountRefundedCents, paymentTransactions.amountCapturedCents));
      break;
    case "authorized":
    case "failed":
    case "canceled":
      conds.push(eq(paymentTransactions.status, filters.status));
      break;
    case "pending":
      conds.push(inArray(paymentTransactions.status, ["pending", "requires_action"]));
      break;
    case "refunded":
      conds.push(gt(paymentTransactions.amountRefundedCents, 0));
      break;
    case "disputed":
      conds.push(isNotNull(paymentTransactions.disputeStatus));
      break;
  }
  if (filters.from && isValidDate(filters.from)) conds.push(gte(paymentTransactions.occurredAt, startOfLocalDate(filters.from, zone).toJSDate()));
  if (filters.to && isValidDate(filters.to)) conds.push(lt(paymentTransactions.occurredAt, startOfLocalDate(addDays(filters.to, 1), zone).toJSDate()));
  const q = typeof filters.q === "string" ? filters.q.trim().slice(0, 100) : "";
  if (q) {
    const pattern = `%${escapeLike(q)}%`;
    const any: SQL[] = [
      ilike(customers.name, pattern),
      ilike(customers.email, pattern),
      ilike(paymentTransactions.description, pattern),
      ilike(paymentTransactions.stripePaymentIntentId, pattern),
      ilike(paymentTransactions.stripeChargeId, pattern),
      ilike(paymentTransactions.stripeInvoiceId, pattern),
    ];
    const digits = q.replace(/\D/g, "");
    if (digits.length === 4 && /^[\s\d*•.-]*$/.test(q)) any.push(eq(paymentTransactions.cardLast4, digits));
    conds.push(or(...any)!);
  }
  return conds;
}

interface ListRow {
  t: TxRow;
  customerName: string | null;
  customerEmail: string | null;
}

function selectTransactions(tx: Tx) {
  return tx
    .select({ t: paymentTransactions, customerName: customers.name, customerEmail: customers.email })
    .from(paymentTransactions)
    .leftJoin(memberships, eq(memberships.id, paymentTransactions.membershipId))
    .leftJoin(customers, customerJoin);
}

function toListItem(row: ListRow, zone: string): TransactionListItem {
  const r = row.t;
  const status = transactionStatus(r);
  return {
    id: r.id,
    occurredAt: r.occurredAt.toISOString(),
    occurredLocal: monthDayTime(r.occurredAt, zone),
    kind: r.kind,
    description: r.description ?? (r.kind === "booking" ? "Booking" : "Membership payment"),
    customerName: row.customerName,
    customerEmail: row.customerEmail,
    amountCents: r.status === "succeeded" && r.amountCapturedCents > 0 ? r.amountCapturedCents : r.amountCents,
    amountRefundedCents: r.amountRefundedCents,
    currency: r.currency,
    statusLabel: status.label,
    statusTone: status.tone,
    cardLabel: formatCard(r.cardBrand, r.cardLast4),
    bookingId: r.bookingId,
    membershipId: r.membershipId,
  };
}

function pageOf(filters: TransactionFilters): { page: number; pageSize: number } {
  const size = Number(filters.pageSize);
  const pageSize = Number.isInteger(size) && size > 0 ? Math.min(size, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
  const p = Number(filters.page);
  const page = Number.isInteger(p) && p > 0 ? Math.min(p, 100_000) : 1;
  return { page, pageSize };
}

// ------------------------------------------------------------------ disputes and payouts

async function loadDisputes(tx: Tx, tenantId: string, zone: string, openOnly: boolean): Promise<DisputeListItem[]> {
  const conds: SQL[] = [eq(paymentDisputes.tenantId, tenantId)];
  if (openOnly) conds.push(inArray(paymentDisputes.status, [...OPEN_DISPUTE_STATUSES]));
  const rows = await tx
    .select({ d: paymentDisputes, customerName: customers.name })
    .from(paymentDisputes)
    .leftJoin(paymentTransactions, eq(paymentTransactions.id, paymentDisputes.transactionId))
    .leftJoin(memberships, eq(memberships.id, paymentTransactions.membershipId))
    .leftJoin(customers, customerJoin)
    .where(and(...conds))
    .orderBy(desc(paymentDisputes.occurredAt))
    .limit(100);
  return rows.map(({ d, customerName }) => {
    const s = disputeStatus(d.status);
    return {
      id: d.id,
      transactionId: d.transactionId,
      customerName,
      amountCents: d.amountCents,
      currency: d.currency,
      reasonLabel: DISPUTE_REASONS[d.reason ?? ""] ?? humanize(d.reason),
      statusLabel: s.label,
      statusTone: s.tone,
      needsResponse: d.status === "needs_response" || d.status === "warning_needs_response",
      evidenceDueLocal: d.evidenceDueBy ? monthDayTime(d.evidenceDueBy, zone) : null,
      openedLocal: monthDay(d.occurredAt, zone),
    };
  });
}

async function loadPayouts(tx: Tx, tenantId: string, zone: string, limit: number): Promise<PayoutListItem[]> {
  const rows = await tx.select().from(payouts).where(eq(payouts.tenantId, tenantId)).orderBy(desc(payouts.occurredAt)).limit(limit);
  return rows.map((p) => {
    const s = payoutStatus(p.status);
    return {
      id: p.id,
      amountCents: p.amountCents,
      currency: p.currency,
      statusLabel: s.label,
      statusTone: s.tone,
      arrivalLocal: p.arrivalDate ? monthDay(p.arrivalDate, zone) : null,
      createdLocal: monthDay(p.occurredAt, zone),
      failureMessage: p.failureMessage,
    };
  });
}

async function lastReconciledAt(tx: Tx, tenantId: string): Promise<Date | null> {
  const [row] = await tx
    .select({ at: auditLog.createdAt })
    .from(auditLog)
    .where(and(eq(auditLog.tenantId, tenantId), eq(auditLog.action, "payment.reconcile")))
    .orderBy(desc(auditLog.createdAt))
    .limit(1);
  return row?.at ?? null;
}

// ------------------------------------------------------------------ summary

/** Dashboard numbers for a period (default this month in the facility time zone). Requires finance.view. */
export async function getFinanceSummary(ctx: StaffContext, period: FinancePeriodInput = {}): Promise<FinanceSummary> {
  requirePermission(ctx, "finance.view");
  const now = new Date();
  const provider = await getPaymentProvider();
  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    const zone = t.timeZone;
    const currency = normalizeCurrency(t.currency) || "usd";
    const p = resolvePeriod(period, zone, now);
    const inPeriod = and(gte(paymentTransactions.occurredAt, p.start), lt(paymentTransactions.occurredAt, p.end));

    // Paid payments in the period (every currency; totals use the facility's).
    const paid = await tx
      .select({
        kind: paymentTransactions.kind,
        currency: paymentTransactions.currency,
        amountCents: paymentTransactions.amountCents,
        captured: paymentTransactions.amountCapturedCents,
        fee: paymentTransactions.applicationFeeCents,
        feeRefunded: paymentTransactions.applicationFeeRefundedCents,
        stripeFee: paymentTransactions.stripeFeeCents,
      })
      .from(paymentTransactions)
      .where(and(eq(paymentTransactions.tenantId, t.id), eq(paymentTransactions.status, "succeeded"), inPeriod));
    const others = new Set<string>();
    let gross = 0;
    let bookingGross = 0;
    let membershipGross = 0;
    let count = 0;
    let processing = 0;
    let estimated = false;
    let platform = 0;
    for (const r of paid) {
      if (normalizeCurrency(r.currency) !== currency) {
        others.add(normalizeCurrency(r.currency));
        continue;
      }
      const amount = r.captured > 0 ? r.captured : r.amountCents;
      gross += amount;
      count++;
      if (r.kind === "booking") bookingGross += amount;
      else membershipGross += amount;
      if (r.stripeFee !== null) processing += r.stripeFee;
      else {
        processing += estimatedStripeFeeCents(amount);
        estimated = true;
      }
      platform += (r.fee ?? 0) - Math.min(r.fee ?? 0, r.feeRefunded);
    }

    const [refunds] = await tx
      .select({ n: sql<number>`coalesce(sum(${paymentRefunds.amountCents}), 0)::int` })
      .from(paymentRefunds)
      .where(
        and(
          eq(paymentRefunds.tenantId, t.id),
          eq(paymentRefunds.status, "succeeded"),
          eq(paymentRefunds.currency, currency),
          gte(paymentRefunds.occurredAt, p.start),
          lt(paymentRefunds.occurredAt, p.end),
        ),
      );
    const refunded = Number(refunds?.n ?? 0);

    // Memberships: active members, MRR, past due.
    const memberRows = await tx
      .select({
        status: memberships.status,
        priceCents: memberships.priceCents,
        currency: memberships.currency,
        interval: memberships.interval,
        intervalCount: memberships.intervalCount,
      })
      .from(memberships)
      .where(and(eq(memberships.tenantId, t.id), inArray(memberships.status, ["active", "trialing", "past_due"])));
    let mrr = 0;
    let pastDueCents = 0;
    let pastDueCount = 0;
    for (const m of memberRows) {
      const sameCurrency = normalizeCurrency(m.currency) === currency;
      if ((m.status === "active" || m.status === "trialing") && sameCurrency) mrr += monthlyEquivalentMinor(m.priceCents, m.interval, m.intervalCount);
      if (m.status === "past_due") {
        pastDueCount++;
        if (sameCurrency) pastDueCents += m.priceCents;
      }
    }

    const [held] = await tx
      .select({ n: sql<number>`count(*)::int`, cents: sql<number>`coalesce(sum(${bookings.priceCents}), 0)::int` })
      .from(bookings)
      .where(and(eq(bookings.tenantId, t.id), eq(bookings.status, "requested"), eq(bookings.currency, currency)));

    const failedWhere = and(eq(paymentTransactions.tenantId, t.id), eq(paymentTransactions.status, "failed"), inPeriod);
    const [failedCount] = await tx.select({ n: sql<number>`count(*)::int` }).from(paymentTransactions).where(failedWhere);
    const failedRows = await selectTransactions(tx)
      .where(failedWhere)
      .orderBy(desc(paymentTransactions.occurredAt), desc(paymentTransactions.id))
      .limit(5);

    const renewals = await tx
      .select({ m: memberships, memberName: customers.name, planName: membershipPlans.name })
      .from(memberships)
      .innerJoin(customers, eq(customers.id, memberships.customerId))
      .innerJoin(membershipPlans, eq(membershipPlans.id, memberships.planId))
      .where(
        and(
          eq(memberships.tenantId, t.id),
          inArray(memberships.status, ["active", "trialing"]),
          eq(memberships.cancelAtPeriodEnd, false),
          gt(memberships.currentPeriodEnd, now),
          lte(memberships.currentPeriodEnd, new Date(now.getTime() + 14 * DAY_MS)),
        ),
      )
      .orderBy(asc(memberships.currentPeriodEnd))
      .limit(20);
    const upcomingRenewals: RenewalItem[] = renewals.map(({ m, memberName, planName }) => ({
      membershipId: m.id,
      memberName,
      planName,
      amountCents: m.priceCents,
      currency: m.currency,
      renewsLocal: monthDay(m.currentPeriodEnd!, zone),
      renewsAt: m.currentPeriodEnd!.toISOString(),
    }));

    const openDisputes = await loadDisputes(tx, t.id, zone, true);
    const [inTransit] = await tx
      .select({ cents: sql<number>`coalesce(sum(${payouts.amountCents}), 0)::int` })
      .from(payouts)
      .where(and(eq(payouts.tenantId, t.id), inArray(payouts.status, ["pending", "in_transit"]), eq(payouts.currency, currency)));
    const lastSync = await lastReconciledAt(tx, t.id);

    return {
      mode: provider.mode,
      currency,
      otherCurrencies: [...others].sort(),
      period: { preset: p.preset, from: p.from, to: p.to, label: p.label },
      grossCents: gross,
      paymentCount: count,
      bookingGrossCents: bookingGross,
      membershipGrossCents: membershipGross,
      refundedCents: refunded,
      processingFeeCents: processing,
      processingFeesEstimated: estimated,
      platformFeeCents: platform,
      netCents: gross - refunded - processing - platform,
      activeMembers: memberRows.length,
      mrrCents: mrr,
      outstanding: {
        heldCents: Number(held?.cents ?? 0),
        heldCount: Number(held?.n ?? 0),
        pastDueCents,
        pastDueCount,
      },
      failedPayments: { count: Number(failedCount?.n ?? 0), recent: failedRows.map((r) => toListItem(r, zone)) },
      upcomingRenewals,
      disputes: {
        openCount: openDisputes.length,
        openCents: openDisputes.filter((d) => normalizeCurrency(d.currency) === currency).reduce((n, d) => n + d.amountCents, 0),
        items: openDisputes,
      },
      payouts: { inTransitCents: Number(inTransit?.cents ?? 0), recent: await loadPayouts(tx, t.id, zone, 5) },
      payoutsReady: !!t.stripeAccountId && t.stripePayoutsEnabled,
      lastSyncedAt: lastSync ? lastSync.toISOString() : null,
    };
  });
}

// ------------------------------------------------------------------ transactions

/** Searchable, filterable, paginated ledger, newest first. Requires finance.view. */
export async function listTransactions(ctx: StaffContext, filters: TransactionFilters = {}): Promise<TransactionPage> {
  requirePermission(ctx, "finance.view");
  const { page, pageSize } = pageOf(filters ?? {});
  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    const conds = transactionConditions(t.id, filters ?? {}, t.timeZone);
    const [total] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(paymentTransactions)
      .leftJoin(memberships, eq(memberships.id, paymentTransactions.membershipId))
      .leftJoin(customers, customerJoin)
      .where(and(...conds));
    const rows = await selectTransactions(tx)
      .where(and(...conds))
      .orderBy(desc(paymentTransactions.occurredAt), desc(paymentTransactions.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    return { items: rows.map((r) => toListItem(r, t.timeZone)), total: Number(total?.n ?? 0), page, pageSize };
  });
}

/** One payment with fees, refunds and disputes; null when missing or another facility's. Requires finance.view. */
export async function getTransaction(ctx: StaffContext, transactionId: string): Promise<TransactionDetail | null> {
  requirePermission(ctx, "finance.view");
  if (!isUuid(transactionId)) return null;
  const provider = await getPaymentProvider();
  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    const zone = t.timeZone;
    const [row] = await selectTransactions(tx)
      .where(and(eq(paymentTransactions.tenantId, t.id), eq(paymentTransactions.id, transactionId)))
      .limit(1);
    if (!row) return null;
    const r = row.t;
    const refundRows = await tx
      .select({ f: paymentRefunds, byName: users.name })
      .from(paymentRefunds)
      .leftJoin(users, and(eq(users.id, paymentRefunds.initiatedByUserId), eq(users.tenantId, t.id)))
      .where(and(eq(paymentRefunds.tenantId, t.id), eq(paymentRefunds.transactionId, r.id)))
      .orderBy(desc(paymentRefunds.occurredAt));
    const refunds: RefundListItem[] = refundRows.map(({ f, byName }) => {
      const s = refundStatus(f.status);
      return {
        id: f.id,
        amountCents: f.amountCents,
        currency: f.currency,
        statusLabel: s.label,
        statusTone: s.tone,
        occurredLocal: monthDayTime(f.occurredAt, zone),
        byName: byName ?? null,
        reason: f.reason,
      };
    });
    const disputes = (await loadDisputes(tx, t.id, zone, false)).filter((d) => d.transactionId === r.id);
    const captured = r.amountCapturedCents > 0 ? r.amountCapturedCents : r.amountCents;
    const refundableCents = r.status === "succeeded" ? Math.max(0, captured - r.amountRefundedCents) : 0;
    const canRefundRole = can(ctx.role, "finance.refund_partial");
    let refundNote: string | null = null;
    if (r.kind === "booking") refundNote = BOOKING_REFUND_NOTE;
    else if (!canRefundRole) refundNote = "Only the owner can refund payments.";
    else if (r.status !== "succeeded") refundNote = "Only paid payments can be refunded.";
    else if (refundableCents <= 0) refundNote = "This payment is fully refunded.";
    const base = dashboardBase(provider.mode);
    return {
      ...toListItem(row, zone),
      applicationFeeCents: r.applicationFeeCents,
      applicationFeeRefundedCents: r.applicationFeeRefundedCents,
      stripeFeeCents: r.stripeFeeCents,
      netCents: r.netCents,
      settlementCurrency: r.settlementCurrency,
      failureMessage: r.failureMessage,
      receiptUrl: r.receiptUrl,
      disputeStatus: r.disputeStatus,
      stripePaymentIntentId: r.stripePaymentIntentId,
      refunds,
      disputes,
      refundableCents,
      canRefund: refundNote === null,
      refundNote,
      stripeDashboardUrl: base && r.stripePaymentIntentId && t.stripeAccountId ? `${base}/payments/${encodeURIComponent(r.stripePaymentIntentId)}` : null,
    };
  });
}

/**
 * Refund a membership payment (full or partial). Booking payments refund
 * through the booking Cancel flow. Requires finance.refund_partial (owner).
 * Idempotent per (transaction, amount already refunded, amount): a retry
 * after a timeout reuses the Stripe idempotency key and never refunds twice.
 */
export async function refundTransaction(ctx: StaffContext, input: RefundInput): Promise<FinanceActionResult> {
  if (!ctx || !can(ctx.role, "finance.refund_partial")) return forbidden("Only the owner can refund payments here.");
  if (!input || !isUuid(input.transactionId)) return { ok: false, error: "not_found", message: "Payment not found." };
  const requested = input.amount;
  if (requested !== "full") {
    const cents = requested?.cents;
    if (typeof cents !== "number" || !Number.isInteger(cents) || cents <= 0) return invalid("Enter a refund amount greater than zero, in whole cents.");
  }
  const limited = await rateLimit(`finance-refund:user:${ctx.userId}`, { limit: 10, windowSeconds: 60 });
  if (!limited.ok) {
    return { ok: false, error: "rate_limited", message: `That's a lot of refunds in a minute. Try again in ${limited.retryAfterSeconds} seconds.` };
  }
  const reason = (input.reason ?? "").trim().slice(0, 500) || null;
  const provider = await getPaymentProvider();
  const now = new Date();
  try {
    return await withTenant(ctx.tenantId, async (tx): Promise<FinanceActionResult> => {
      const t = await tenantById(tx, ctx.tenantId);
      const [row] = await tx
        .select()
        .from(paymentTransactions)
        .where(and(eq(paymentTransactions.tenantId, t.id), eq(paymentTransactions.id, input.transactionId)))
        .for("update")
        .limit(1);
      if (!row) return { ok: false, error: "not_found", message: "Payment not found." };
      if (row.kind === "booking") return invalid(BOOKING_REFUND_NOTE);
      if (row.status !== "succeeded" || !row.stripePaymentIntentId) return invalid("Only paid payments can be refunded.");
      const captured = row.amountCapturedCents > 0 ? row.amountCapturedCents : row.amountCents;
      const refundable = Math.max(0, captured - row.amountRefundedCents);
      if (refundable <= 0) return { ok: false, error: "conflict", message: "This payment is already fully refunded." };
      const amount = requested === "full" ? refundable : requested.cents;
      if (amount > refundable) return invalid(`You can refund up to ${formatMoney(refundable, row.currency)}.`);
      if (provider.mode === "stripe" && !t.stripeAccountId) return { ok: false, error: "unavailable", message: "Payouts aren't connected, so refunds can't be made here." };

      let result: Awaited<ReturnType<typeof provider.refund>>;
      try {
        result = await provider.refund({
          stripeAccountId: t.stripeAccountId,
          paymentIntentId: row.stripePaymentIntentId,
          amountCents: amount,
          refundApplicationFee: true,
          idempotencyKey: `refund-tx-${row.id}-${row.amountRefundedCents}-${amount}`,
          metadata: refundMetadata(t.id, { transaction_id: row.id, membership_id: row.membershipId, initiated_by: ctx.userId }),
        });
      } catch (err) {
        logPaymentError(`refund ${row.id}`, err);
        return {
          ok: false,
          error: "unavailable",
          message: "Stripe didn't answer, so nothing was recorded. Try again; the customer won't be refunded twice.",
        };
      }
      if (!result.ok) {
        logPaymentError(`refund ${row.id}`, result.reason);
        return { ok: false, error: "payment_error", message: "Stripe didn't accept the refund. Check this payment in your Stripe Dashboard." };
      }
      await recordRefund(tx, {
        tenantId: t.id,
        paymentIntentId: row.stripePaymentIntentId,
        refundId: result.refundId,
        amountCents: result.amountRefundedCents,
        currency: row.currency,
        initiatedByUserId: ctx.userId,
        reason,
        now,
      });
      await writeAudit(tx, {
        tenantId: t.id,
        actorType: "staff",
        actorId: ctx.userId,
        action: "payment.refund",
        targetType: "payment",
        targetId: row.id,
        reason,
        data: { amountCents: result.amountRefundedCents, currency: row.currency, refundId: result.refundId, kind: row.kind },
        at: now,
      });
      const name = await customerFirstName(tx, row);
      return { ok: true, message: `Refunded ${formatMoney(result.amountRefundedCents, row.currency)}${name ? ` to ${name}` : ""}.` };
    });
  } catch (err) {
    console.error(`[finance] refund ${input.transactionId} failed:`, err);
    return { ok: false, error: "unavailable", message: "Something went wrong saving the refund. Try again; the customer won't be refunded twice." };
  }
}

async function customerFirstName(tx: Tx, row: TxRow): Promise<string | null> {
  let customerId = row.customerId;
  if (!customerId && row.membershipId) {
    const [m] = await tx.select({ c: memberships.customerId }).from(memberships).where(eq(memberships.id, row.membershipId)).limit(1);
    customerId = m?.c ?? null;
  }
  if (!customerId) return null;
  const [c] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, customerId)).limit(1);
  return c?.name.trim().split(/\s+/)[0] || null;
}

// ------------------------------------------------------------------ CSV

const NUMERIC = /^-?\d+(\.\d+)?$/;

/**
 * One CSV cell (RFC 4180), with a spreadsheet formula-injection guard:
 * text starting with = + - @ tab or CR gets a leading apostrophe. Plain
 * numbers (e.g. a negative net "-1.20") are left as numbers.
 */
export function csvCell(value: string | number | null | undefined): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s) && !NUMERIC.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: (string | number | null | undefined)[][]): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** CSV of the filtered ledger (all pages, up to 10,000 rows). Requires finance.export. */
export async function exportTransactionsCsv(
  ctx: StaffContext,
  filters: TransactionFilters = {},
): Promise<{ filename: string; csv: string }> {
  requirePermission(ctx, "finance.export");
  const now = new Date();
  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    const zone = t.timeZone;
    const rows = await selectTransactions(tx)
      .where(and(...transactionConditions(t.id, filters ?? {}, zone)))
      .orderBy(desc(paymentTransactions.occurredAt), desc(paymentTransactions.id))
      .limit(CSV_ROW_CAP);
    const header = [
      `Date (${zoneLabel(zone, now)})`,
      "Type",
      "Description",
      "Customer",
      "Email",
      "Status",
      "Amount",
      "Refunded",
      "Tymo fee",
      "Processing fee",
      "Processing fee estimated",
      "Net",
      "Currency",
      "Card",
      "Stripe payment ID",
    ];
    const lines: (string | number | null)[][] = [header];
    for (const row of rows) {
      const r = row.t;
      const item = toListItem(row, zone);
      const paid = r.status === "succeeded";
      const amount = item.amountCents;
      const platform = paid ? (r.applicationFeeCents ?? 0) - Math.min(r.applicationFeeCents ?? 0, r.applicationFeeRefundedCents) : null;
      const processing = paid ? (r.stripeFeeCents ?? estimatedStripeFeeCents(amount)) : null;
      const net = paid ? amount - r.amountRefundedCents - (processing ?? 0) - (platform ?? 0) : null;
      const money = (v: number | null) => (v === null ? "" : minorToDecimalString(v, r.currency));
      lines.push([
        dt(r.occurredAt, zone).toFormat("yyyy-MM-dd HH:mm"),
        r.kind === "booking" ? "Booking" : "Membership",
        item.description,
        item.customerName,
        item.customerEmail,
        item.statusLabel,
        money(amount),
        money(r.amountRefundedCents),
        money(platform),
        money(processing),
        paid ? (r.stripeFeeCents === null ? "yes" : "no") : "",
        money(net),
        r.currency.toUpperCase(),
        item.cardLabel,
        r.stripePaymentIntentId,
      ]);
    }
    const range = filters?.from || filters?.to ? `${filters.from ?? "start"}-to-${filters.to ?? localDate(now, zone)}` : localDate(now, zone);
    // Financial audit trail: who exported which slice of the ledger, and how much of it.
    await writeAudit(tx, {
      tenantId: t.id,
      actorType: "staff",
      actorId: ctx.userId,
      action: "payment.export",
      targetType: "tenant",
      targetId: t.id,
      data: {
        rows: rows.length,
        capped: rows.length >= CSV_ROW_CAP,
        filters: { q: filters?.q ?? null, kind: filters?.kind ?? null, status: filters?.status ?? null, from: filters?.from ?? null, to: filters?.to ?? null },
      },
      at: now,
    });
    return { filename: `payments-${t.slug}-${range}.csv`, csv: toCsv(lines) };
  });
}

// ------------------------------------------------------------------ payouts, disputes, connect

/** Payout history, newest first. Requires finance.view. */
export async function listPayouts(ctx: StaffContext, opts: { limit?: number } = {}): Promise<PayoutListItem[]> {
  requirePermission(ctx, "finance.view");
  const n = Number(opts?.limit);
  const limit = Number.isInteger(n) && n > 0 ? Math.min(n, 100) : 20;
  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    return loadPayouts(tx, t.id, t.timeZone, limit);
  });
}

/** Disputes, newest first. Requires finance.view. */
export async function listDisputes(ctx: StaffContext, opts: { openOnly?: boolean } = {}): Promise<DisputeListItem[]> {
  requirePermission(ctx, "finance.view");
  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    return loadDisputes(tx, t.id, t.timeZone, !!opts?.openOnly);
  });
}

export function connectStatusOf(t: TenantRow, mode: "stripe" | "fake"): Pick<ConnectStatusView, "statusLabel" | "statusTone"> {
  if (!t.stripeAccountId) return { statusLabel: "Not connected", statusTone: "neutral" };
  const reason = t.stripeDisabledReason;
  if (reason && (reason.startsWith("rejected.") || reason === "listed" || reason === "platform_paused" || reason === "other")) {
    return { statusLabel: "Restricted", statusTone: "bad" };
  }
  if (t.stripeChargesEnabled && (t.stripePayoutsEnabled || mode === "fake")) return { statusLabel: "Connected", statusTone: "good" };
  if (reason === "requirements.past_due") return { statusLabel: "Restricted", statusTone: "bad" };
  if ((t.stripeRequirementsDue ?? []).length > 0 || !t.stripeDetailsSubmitted || reason === "action_required.requested_capabilities") {
    return { statusLabel: "Needs details", statusTone: "waiting" };
  }
  return { statusLabel: "Under review", statusTone: "waiting" };
}

/** Connect onboarding and verification status in words. Any staff may read it; only owners act on it. */
export async function getConnectStatus(ctx: StaffContext): Promise<ConnectStatusView> {
  if (!ctx?.tenantId || (ctx.role !== "owner" && ctx.role !== "staff")) throw new PermissionError("finance.view");
  const provider = await getPaymentProvider();
  return withTenant(ctx.tenantId, async (tx) => {
    const t = await tenantById(tx, ctx.tenantId);
    const currency = normalizeCurrency(t.currency) || "usd";
    const status = connectStatusOf(t, provider.mode);
    const base = dashboardBase(provider.mode);
    return {
      mode: provider.mode,
      connected: !!t.stripeAccountId,
      chargesEnabled: t.stripeChargesEnabled,
      payoutsEnabled: t.stripePayoutsEnabled,
      detailsSubmitted: t.stripeDetailsSubmitted,
      ...status,
      requirementsDue: requirementWords(t.stripeRequirementsDue ?? []),
      disabledReason: disabledReasonWords(t.stripeDisabledReason),
      country: t.country,
      currency,
      feeLabel: feeLabel(resolveFeeBps(t.platformFeeBps, env.tymoFeeBps), t.platformFeeFixedCents, currency),
      walletsReady: provider.mode === "fake" ? !!t.stripeAccountId : !!t.stripeWalletDomainAt,
      lastSyncedAt: t.stripeAccountSyncedAt ? t.stripeAccountSyncedAt.toISOString() : null,
      dashboardUrl: base && t.stripeAccountId ? base : null,
    };
  });
}

/** Reconcile this facility's ledger and payouts with Stripe now. Requires finance.reconcile. */
export async function syncWithStripe(ctx: StaffContext): Promise<FinanceActionResult> {
  if (!ctx || !can(ctx.role, "finance.reconcile")) return forbidden("Only the owner can sync with Stripe.");
  const provider = await getPaymentProvider();
  if (provider.mode !== "stripe") return { ok: true, message: "Demo payments: nothing to sync." };
  const limited = await rateLimit(`finance-sync:tenant:${ctx.tenantId}`, { limit: 1, windowSeconds: 60 });
  if (!limited.ok) {
    return { ok: false, error: "rate_limited", message: `Synced a moment ago. Try again in ${limited.retryAfterSeconds} seconds.` };
  }
  try {
    const report = await reconcileTenant(ctx.tenantId);
    const fixed = report.inserted + report.updated;
    const message =
      fixed === 0
        ? `Checked ${report.checked} ${report.checked === 1 ? "item" : "items"} with Stripe. Everything matches.`
        : `Checked ${report.checked} ${report.checked === 1 ? "item" : "items"} with Stripe. Added ${report.inserted} and updated ${report.updated}.`;
    return { ok: true, message };
  } catch (err) {
    console.error(`[finance] sync for ${ctx.tenantId} failed:`, err);
    return { ok: false, error: "unavailable", message: "Couldn't reach Stripe. Try again in a few minutes." };
  }
}
