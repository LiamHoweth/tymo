import "server-only";
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@tymo/db";
import { auditLog, membershipPlans, memberships, paymentTransactions } from "@tymo/db/schema";
import { isNewerSnapshot } from "./sync";
import type { CheckoutSessionInfo, InvoiceInfo, PaymentEvent, SubscriptionInfo } from "./types";

/**
 * Apply checkout, subscription and invoice events to memberships (and link
 * membership invoice payments in payment_transactions) for one tenant.
 * Called by ./sync.ts inside the event's transaction (system role, tenant
 * already resolved), and by the memberships engine for snapshots it reads
 * from the provider itself (return from checkout, staff cancel/resume).
 *
 * The system role bypasses row-level security, so every query here filters
 * by tenant_id explicitly. A membership changes only from provider state:
 *  - checkout.session.completed stores the customer and subscription ids and
 *    activates a pending membership once Stripe says the session is paid;
 *  - subscription snapshots are authoritative for status, period and
 *    cancellation, guarded by memberships.stripe_synced_at so an older
 *    snapshot never overwrites a newer one;
 *  - invoices record the last payment problem in words and link the
 *    invoice's PaymentIntent to the membership in the ledger.
 */

type BillingEvent = Extract<PaymentEvent, { kind: "checkout" | "subscription" | "invoice" }>;
type MembershipRow = typeof memberships.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

export async function applyBillingEvent(tx: Tx, tenantId: string, event: BillingEvent): Promise<void> {
  switch (event.kind) {
    case "checkout":
      await applyCheckoutSnapshot(tx, tenantId, event.session, { sourceType: event.sourceType });
      return;
    case "subscription":
      await applySubscriptionSnapshot(tx, tenantId, event.subscription, event.observedAt, { sourceType: event.sourceType });
      return;
    case "invoice":
      await applyInvoiceSnapshot(tx, tenantId, event.invoice, { sourceType: event.sourceType, livemode: event.livemode });
      return;
  }
}

export interface SnapshotActor {
  type: "staff" | "customer" | "system";
  id: string | null;
}

const SYSTEM: SnapshotActor = { type: "system", id: null };

async function audit(
  tx: Tx,
  tenantId: string,
  membershipId: string,
  action: string,
  actor: SnapshotActor,
  data: Record<string, unknown>,
): Promise<void> {
  await tx.insert(auditLog).values({
    tenantId,
    actorType: actor.type,
    actorId: actor.id,
    action,
    targetType: "membership",
    targetId: membershipId,
    data,
    createdAt: new Date(),
  });
}

async function membershipById(tx: Tx, tenantId: string, id: unknown): Promise<MembershipRow | null> {
  if (!isUuid(id)) return null;
  const [row] = await tx
    .select()
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, id)))
    .for("update")
    .limit(1);
  return row ?? null;
}

async function membershipBy(
  tx: Tx,
  tenantId: string,
  column: typeof memberships.stripeSubscriptionId | typeof memberships.stripeCheckoutSessionId,
  value: string | null,
): Promise<MembershipRow | null> {
  if (!value) return null;
  const [row] = await tx
    .select()
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), eq(column, value)))
    .for("update")
    .limit(1);
  return row ?? null;
}

// ---------------------------------------------------------------- checkout

/**
 * checkout.session.completed / expired. Finds the membership by
 * client_reference_id, metadata.membership_id, then the stored session id,
 * always within the tenant. Returns the membership id it touched.
 */
export async function applyCheckoutSnapshot(
  tx: Tx,
  tenantId: string,
  session: CheckoutSessionInfo,
  opts: { sourceType: string },
): Promise<string | null> {
  if (session.mode !== "subscription") return null;
  let m =
    (await membershipById(tx, tenantId, session.clientReferenceId)) ??
    (await membershipById(tx, tenantId, session.metadata?.membership_id)) ??
    (await membershipBy(tx, tenantId, memberships.stripeCheckoutSessionId, session.sessionId));
  if (!m) {
    console.warn(`[memberships] ${opts.sourceType} ${session.sessionId}: no membership in this facility`);
    return null;
  }
  // A membership has one checkout session; never let another session take it over.
  if (m.stripeCheckoutSessionId && m.stripeCheckoutSessionId !== session.sessionId) {
    const bySession = await membershipBy(tx, tenantId, memberships.stripeCheckoutSessionId, session.sessionId);
    if (!bySession) {
      console.warn(`[memberships] ${opts.sourceType} ${session.sessionId}: membership ${m.id} belongs to another session`);
      return null;
    }
    m = bySession;
  }

  const now = new Date();
  if (session.status === "complete") {
    const activate = (m.status === "pending" || m.status === "expired") && session.paymentStatus === "paid";
    const nextStatus = activate ? "active" : m.status;
    await tx
      .update(memberships)
      .set({
        stripeCheckoutSessionId: m.stripeCheckoutSessionId ?? session.sessionId,
        stripeCustomerId: session.customerId ?? m.stripeCustomerId,
        stripeSubscriptionId: m.stripeSubscriptionId ?? session.subscriptionId,
        status: nextStatus,
        updatedAt: now,
        version: m.version + 1,
      })
      .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, m.id)));
    if (nextStatus !== m.status) {
      await audit(tx, tenantId, m.id, "membership.status", SYSTEM, { from: m.status, to: nextStatus, source: opts.sourceType });
    }
  } else if (session.status === "expired" && m.status === "pending") {
    await tx
      .update(memberships)
      .set({ status: "expired", updatedAt: now, version: m.version + 1 })
      .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, m.id)));
    await audit(tx, tenantId, m.id, "membership.status", SYSTEM, { from: m.status, to: "expired", source: opts.sourceType });
  }
  return m.id;
}

// ------------------------------------------------------------ subscription

/**
 * Apply a subscription snapshot (webhook, server-side re-read, or the
 * answer to a staff cancel/resume). Ignored when the membership already
 * holds a newer snapshot. `flagAudit: false` skips the system audit row for
 * cancel-at-period-end changes (the caller writes its own staff row).
 */
export async function applySubscriptionSnapshot(
  tx: Tx,
  tenantId: string,
  sub: SubscriptionInfo,
  observedAt: Date,
  opts: { sourceType: string; actor?: SnapshotActor; flagAudit?: boolean },
): Promise<{ applied: boolean; membershipId: string | null }> {
  let m = await membershipBy(tx, tenantId, memberships.stripeSubscriptionId, sub.subscriptionId);
  if (!m) {
    const byMeta = await membershipById(tx, tenantId, sub.metadata?.membership_id);
    // Metadata may only link a membership that has no subscription yet.
    if (byMeta && (!byMeta.stripeSubscriptionId || byMeta.stripeSubscriptionId === sub.subscriptionId)) m = byMeta;
  }
  if (!m) {
    console.warn(`[memberships] ${opts.sourceType} ${sub.subscriptionId}: no membership in this facility`);
    return { applied: false, membershipId: null };
  }
  if (!isNewerSnapshot(observedAt, m.stripeSyncedAt)) return { applied: false, membershipId: m.id };

  const status = sub.status;
  const cancelAtPeriodEnd = status === "canceled" ? false : sub.cancelAtPeriodEnd;
  await tx
    .update(memberships)
    .set({
      status,
      stripeSubscriptionId: sub.subscriptionId,
      stripeCustomerId: sub.customerId ?? m.stripeCustomerId,
      // Missing periods (a partial snapshot) keep what we had.
      currentPeriodStart: sub.currentPeriodStart ?? m.currentPeriodStart,
      currentPeriodEnd: sub.currentPeriodEnd ?? m.currentPeriodEnd,
      cancelAtPeriodEnd,
      canceledAt: sub.canceledAt,
      endedAt: sub.endedAt,
      lastPaymentError: status === "active" || status === "trialing" ? null : m.lastPaymentError,
      stripeSyncedAt: observedAt,
      updatedAt: new Date(),
      version: m.version + 1,
    })
    .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, m.id)));

  const actor = opts.actor ?? SYSTEM;
  if (status !== m.status) {
    await audit(tx, tenantId, m.id, "membership.status", actor, { from: m.status, to: status, source: opts.sourceType });
  }
  if (opts.flagAudit !== false && status !== "canceled" && cancelAtPeriodEnd !== m.cancelAtPeriodEnd) {
    await audit(tx, tenantId, m.id, "membership.cancel_at_period_end", actor, {
      cancelAtPeriodEnd,
      periodEnd: (sub.currentPeriodEnd ?? m.currentPeriodEnd)?.toISOString() ?? null,
      source: opts.sourceType,
    });
  }
  return { applied: true, membershipId: m.id };
}

// ----------------------------------------------------------------- invoice

/** Stripe's decline text in plain words for staff and members. */
export function paymentErrorWords(raw: string | null | undefined): string {
  const text = (raw ?? "").trim();
  const t = text.toLowerCase();
  if (!t) return "Payment failed";
  if (t.includes("insufficient")) return "Card declined: not enough funds";
  if (t.includes("expired")) return "Card expired";
  if (t.includes("authenticat") || t.includes("requires_action") || t.includes("action_required")) {
    return "The bank asked the member to confirm the payment";
  }
  if (t.includes("incorrect") || t.includes("invalid_number") || t.includes("invalid number")) return "Card number was wrong";
  if (t.includes("cvc")) return "Card security code was wrong";
  if (t.includes("lost") || t.includes("stolen")) return "Card declined";
  if (t.includes("declin")) return "Card declined";
  if (t.includes("processing")) return "The card network had a problem; Stripe will retry";
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

/**
 * invoice.paid / payment_failed / payment_action_required. Clears or
 * records the membership's last payment problem and links the invoice's
 * PaymentIntent to the membership in payment_transactions.
 *
 * Ledger linking protocol (shared with ./sync-ledger.ts, which owns money
 * and status columns): upsert on stripe_payment_intent_id. On conflict only
 * kind, membership_id, customer_id, stripe_invoice_id and description are
 * set, and only when the existing row belongs to this tenant. On insert the
 * row also gets the invoice's amounts, status and time; stripe_synced_at
 * stays null so the payment snapshot always lands on top.
 */
export async function applyInvoiceSnapshot(
  tx: Tx,
  tenantId: string,
  invoice: InvoiceInfo,
  opts: { sourceType: string; livemode: boolean },
): Promise<string | null> {
  const m = await membershipBy(tx, tenantId, memberships.stripeSubscriptionId, invoice.subscriptionId);
  if (!m) {
    if (invoice.subscriptionId) console.warn(`[memberships] ${opts.sourceType} ${invoice.invoiceId}: no membership in this facility`);
    return null;
  }

  const paid = invoice.status === "paid";
  const failedAttempt = invoice.status === "open" && invoice.attemptCount > 0 && !!invoice.lastPaymentError;
  const now = new Date();

  if (paid && m.lastPaymentError) {
    await tx
      .update(memberships)
      .set({ lastPaymentError: null, updatedAt: now, version: m.version + 1 })
      .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, m.id)));
  } else if (failedAttempt && !(await invoiceAlreadyPaid(tx, tenantId, invoice))) {
    const words = paymentErrorWords(invoice.lastPaymentError);
    await tx
      .update(memberships)
      .set({ lastPaymentError: words, updatedAt: now, version: m.version + 1 })
      .where(and(eq(memberships.tenantId, tenantId), eq(memberships.id, m.id)));
    await audit(tx, tenantId, m.id, "membership.payment_failed", SYSTEM, {
      invoiceId: invoice.invoiceId,
      message: words,
      attempt: invoice.attemptCount,
      nextAttemptAt: invoice.nextPaymentAttempt?.toISOString() ?? null,
    });
  }

  if (invoice.paymentIntentId) {
    const [plan] = await tx
      .select({ name: membershipPlans.name })
      .from(membershipPlans)
      .where(and(eq(membershipPlans.tenantId, tenantId), eq(membershipPlans.id, m.planId)))
      .limit(1);
    const planName = plan?.name ?? "Membership";
    const description = `${planName} · ${invoice.billingReason === "subscription_create" ? "first payment" : "renewal"}`;
    await tx
      .insert(paymentTransactions)
      .values({
        tenantId,
        kind: "membership",
        membershipId: m.id,
        customerId: m.customerId,
        stripeInvoiceId: invoice.invoiceId,
        description,
        stripePaymentIntentId: invoice.paymentIntentId,
        currency: invoice.currency || m.currency,
        amountCents: invoice.amountDueCents,
        amountCapturedCents: invoice.amountPaidCents,
        status: paid ? "succeeded" : failedAttempt ? "failed" : "pending",
        livemode: opts.livemode,
        occurredAt: invoice.createdAt,
      })
      .onConflictDoUpdate({
        target: paymentTransactions.stripePaymentIntentId,
        set: {
          kind: "membership",
          membershipId: m.id,
          customerId: m.customerId,
          stripeInvoiceId: invoice.invoiceId,
          description,
          updatedAt: now,
        },
        // Another facility's payment with this id stays untouched.
        setWhere: sql`${paymentTransactions.tenantId} = ${tenantId}`,
      });
  }
  return m.id;
}

/** True when the ledger already shows this invoice's payment as succeeded (a late failure event must not undo it). */
async function invoiceAlreadyPaid(tx: Tx, tenantId: string, invoice: InvoiceInfo): Promise<boolean> {
  if (!invoice.paymentIntentId) return false;
  const [row] = await tx
    .select({ status: paymentTransactions.status })
    .from(paymentTransactions)
    .where(and(eq(paymentTransactions.tenantId, tenantId), eq(paymentTransactions.stripePaymentIntentId, invoice.paymentIntentId)))
    .limit(1);
  return row?.status === "succeeded";
}
