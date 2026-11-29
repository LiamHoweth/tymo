import "server-only";
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@tymo/db";
import { auditLog, bookings, paymentDisputes, paymentTransactions, payouts, tenants } from "@tymo/db/schema";
import {
  isUuidLike,
  upsertLedgerPayment,
  upsertRefundAndApply,
  type LedgerOutcome,
  type LedgerRow,
} from "./ledger";
import { isNewerSnapshot } from "./sync";
import type { DisputeInfo, PaymentDetails, PaymentEvent, PayoutInfo, RefundInfo } from "./types";

type LedgerEvent = Extract<PaymentEvent, { kind: "account" | "payment" | "refund" | "dispute" | "payout" }>;
type BookingRow = typeof bookings.$inferSelect;

/**
 * Apply account, payment, refund, dispute and payout events to tenants /
 * payment_transactions / payment_refunds / payment_disputes / payouts for
 * one tenant. Called by ./sync.ts inside the event's transaction (system
 * role, tenant already resolved) and by ./reconcile.ts. The system role
 * bypasses RLS, so every query here filters by tenant explicitly.
 *
 * Only Tymo's own payments are imported: a booking payment carries
 * metadata.booking_id (and metadata.tenant_id, which must match), a
 * membership payment carries an invoice id. Facilities have full Stripe
 * Dashboards and may take other payments; those are never copied.
 */
export async function applyLedgerEvent(tx: Tx, tenantId: string, event: LedgerEvent): Promise<void> {
  await applyLedgerEventWithOutcome(tx, tenantId, event);
}

/** Same as applyLedgerEvent, reporting what happened (reconciliation counts it). */
export async function applyLedgerEventWithOutcome(tx: Tx, tenantId: string, event: LedgerEvent): Promise<LedgerOutcome> {
  switch (event.kind) {
    case "account":
      return applyAccount(tx, tenantId, event.account, event.observedAt);
    case "payment":
      return applyPayment(tx, tenantId, event.payment, event.observedAt, event.livemode);
    case "refund":
      return applyRefund(tx, tenantId, event.refund, event.observedAt);
    case "dispute":
      return applyDispute(tx, tenantId, event.dispute, event.observedAt);
    case "payout":
      return applyPayout(tx, tenantId, event.payout, event.observedAt);
  }
}

// ------------------------------------------------------------------ account

async function applyAccount(
  tx: Tx,
  tenantId: string,
  account: Extract<LedgerEvent, { kind: "account" }>["account"],
  observedAt: Date,
): Promise<LedgerOutcome> {
  const [t] = await tx.select().from(tenants).where(eq(tenants.id, tenantId)).for("update").limit(1);
  if (!t || t.stripeAccountId !== account.accountId) return "ignored";
  if (!isNewerSnapshot(observedAt, t.stripeAccountSyncedAt)) return "unchanged";
  await tx
    .update(tenants)
    .set({
      stripeChargesEnabled: account.chargesEnabled,
      stripeDetailsSubmitted: account.detailsSubmitted,
      stripePayoutsEnabled: account.payoutsEnabled,
      stripeRequirementsDue: account.requirementsDue ?? [],
      stripeDisabledReason: account.disabledReason ?? null,
      stripeAccountSyncedAt: observedAt,
    })
    .where(eq(tenants.id, tenantId));
  return "updated";
}

// ------------------------------------------------------------------ payment

async function lockBookingRow(tx: Tx, tenantId: string, bookingId: string | null): Promise<BookingRow | null> {
  if (!isUuidLike(bookingId)) return null;
  const [b] = await tx
    .select()
    .from(bookings)
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, bookingId)))
    .for("update")
    .limit(1);
  return b ?? null;
}

/** Ledger-owned columns from a Stripe payment snapshot. */
function patchFromDetails(p: PaymentDetails, livemode: boolean) {
  return {
    status: p.status,
    currency: p.currency,
    amountCents: p.amountCents,
    amountCapturedCents: p.amountCapturedCents,
    amountRefundedCents: p.amountRefundedCents,
    applicationFeeCents: p.applicationFeeCents,
    applicationFeeRefundedCents: p.applicationFeeRefundedCents,
    stripeFeeCents: p.stripeFeeCents,
    netCents: p.netCents,
    settlementCurrency: p.settlementCurrency,
    cardBrand: p.cardBrand,
    cardLast4: p.cardLast4,
    receiptUrl: p.receiptUrl,
    failureCode: p.failureCode,
    failureMessage: p.failureMessage,
    disputeStatus: p.disputeStatus,
    stripeChargeId: p.chargeId,
    livemode: p.livemode ?? livemode,
    occurredAt: p.createdAt,
  };
}

async function applyPayment(tx: Tx, tenantId: string, p: PaymentDetails, observedAt: Date, livemode: boolean): Promise<LedgerOutcome> {
  const meta = p.metadata ?? {};
  if (meta.tenant_id && meta.tenant_id !== tenantId) {
    console.warn(`[ledger] payment ${p.paymentIntentId}: metadata names another facility; ignored`);
    return "ignored";
  }
  let kind: "booking" | "membership";
  let booking: BookingRow | null = null;
  if (meta.booking_id) {
    if (meta.tenant_id !== tenantId) {
      console.warn(`[ledger] payment ${p.paymentIntentId}: booking payment without this facility's tenant_id; ignored`);
      return "ignored";
    }
    kind = "booking";
    // Lock the booking before the ledger row (same order as the engine).
    booking = await lockBookingRow(tx, tenantId, meta.booking_id);
    if (!booking) console.warn(`[ledger] payment ${p.paymentIntentId}: booking ${meta.booking_id} not found`);
  } else if (p.invoiceId) {
    kind = "membership";
  } else {
    return "ignored"; // Not a Tymo payment (taken in the facility's own Dashboard or another app).
  }

  // Bookings enter the ledger once the card is held; abandoned checkouts stay out.
  const create = kind === "membership" || p.status === "authorized" || p.status === "succeeded";
  const res = await upsertLedgerPayment(tx, {
    tenantId,
    paymentIntentId: p.paymentIntentId,
    observedAt,
    create,
    patch: patchFromDetails(p, livemode),
    insert: {
      kind,
      bookingId: booking?.id ?? null,
      customerId: booking?.customerId ?? null,
      description: p.description,
      stripeInvoiceId: p.invoiceId,
    },
  });
  if (booking && res.row) await mirrorExternalRefund(tx, tenantId, booking, res.row);
  return res.outcome === "missing" ? "ignored" : res.outcome;
}

/**
 * A booking's payment was refunded beyond what the booking records (a
 * refund made in the facility's Stripe Dashboard): copy it onto the
 * booking so staff and the customer see it, and note it in the audit log.
 */
async function mirrorExternalRefund(tx: Tx, tenantId: string, booking: BookingRow, row: LedgerRow): Promise<void> {
  const refunded = row.amountRefundedCents;
  if (refunded <= booking.amountRefundedCents) return;
  const captured = booking.amountCapturedCents > 0 ? booking.amountCapturedCents : row.amountCapturedCents;
  const now = new Date();
  await tx
    .update(bookings)
    .set({
      amountRefundedCents: refunded,
      paymentStatus: captured > 0 && refunded >= captured ? "refunded" : "partially_refunded",
      updatedAt: now,
      version: sql`${bookings.version} + 1`,
    })
    .where(and(eq(bookings.tenantId, tenantId), eq(bookings.id, booking.id)));
  await tx.insert(auditLog).values({
    tenantId,
    actorType: "system",
    action: "payment.refund_external",
    targetType: "booking",
    targetId: booking.id,
    reason: "Refunded outside Tymo (Stripe Dashboard)",
    data: {
      refundCents: refunded - booking.amountRefundedCents,
      totalRefundedCents: refunded,
      paymentIntentId: row.stripePaymentIntentId,
    },
    createdAt: now,
  });
}

// ------------------------------------------------------------------ refund

/** A payment of this tenant by PaymentIntent id, else by charge id (no lock). */
async function findPayment(tx: Tx, tenantId: string, paymentIntentId: string | null, chargeId: string | null): Promise<LedgerRow | null> {
  if (paymentIntentId) {
    const [row] = await tx
      .select()
      .from(paymentTransactions)
      .where(and(eq(paymentTransactions.tenantId, tenantId), eq(paymentTransactions.stripePaymentIntentId, paymentIntentId)))
      .limit(1);
    if (row) return row;
  }
  if (chargeId) {
    const [row] = await tx
      .select()
      .from(paymentTransactions)
      .where(and(eq(paymentTransactions.tenantId, tenantId), eq(paymentTransactions.stripeChargeId, chargeId)))
      .limit(1);
    if (row) return row;
  }
  return null;
}

async function lockPayment(tx: Tx, id: string): Promise<LedgerRow> {
  const [row] = await tx.select().from(paymentTransactions).where(eq(paymentTransactions.id, id)).for("update").limit(1);
  return row;
}

async function applyRefund(tx: Tx, tenantId: string, r: RefundInfo, observedAt: Date): Promise<LedgerOutcome> {
  const found = await findPayment(tx, tenantId, r.paymentIntentId, r.chargeId);
  if (!found) {
    if (r.metadata?.tenant_id === tenantId) console.warn(`[ledger] refund ${r.refundId}: payment not in the ledger yet`);
    return "ignored";
  }
  const booking = await lockBookingRow(tx, tenantId, found.bookingId);
  const txRow = await lockPayment(tx, found.id);
  const res = await upsertRefundAndApply(tx, {
    tenantId,
    transaction: txRow,
    refundId: r.refundId,
    amountCents: r.amountCents,
    currency: r.currency,
    status: r.status,
    reason: r.reason,
    failureReason: r.failureReason,
    occurredAt: r.createdAt,
    observedAt,
    // Tymo's refunds carry tenant_id in metadata and always return Tymo's fee.
    returnsFee: r.metadata?.tenant_id === tenantId,
  });
  if (booking) await mirrorExternalRefund(tx, tenantId, booking, res.transaction);
  return res.outcome;
}

// ------------------------------------------------------------------ dispute

async function applyDispute(tx: Tx, tenantId: string, d: DisputeInfo, observedAt: Date): Promise<LedgerOutcome> {
  const found = await findPayment(tx, tenantId, d.paymentIntentId, d.chargeId);
  if (!found) {
    console.warn(`[ledger] dispute ${d.disputeId}: not a Tymo payment of this facility; ignored`);
    return "ignored";
  }
  const txRow = await lockPayment(tx, found.id);
  const [existing] = await tx
    .select()
    .from(paymentDisputes)
    .where(eq(paymentDisputes.stripeDisputeId, d.disputeId))
    .for("update")
    .limit(1);
  if (existing && existing.tenantId !== tenantId) {
    console.warn(`[ledger] dispute ${d.disputeId} belongs to another facility; not changed`);
    return "ignored";
  }
  if (existing && !isNewerSnapshot(observedAt, existing.stripeSyncedAt)) return "unchanged";
  const now = new Date();
  const values = {
    transactionId: txRow.id,
    stripeChargeId: d.chargeId ?? txRow.stripeChargeId,
    amountCents: d.amountCents,
    currency: d.currency.toLowerCase(),
    reason: d.reason,
    status: d.status,
    evidenceDueBy: d.evidenceDueBy,
    occurredAt: d.createdAt,
    stripeSyncedAt: observedAt,
    updatedAt: now,
  };
  if (existing) {
    await tx.update(paymentDisputes).set(values).where(eq(paymentDisputes.id, existing.id));
  } else {
    await tx.insert(paymentDisputes).values({ tenantId, stripeDisputeId: d.disputeId, createdAt: now, ...values });
  }
  if (txRow.disputeStatus !== d.status) {
    await tx.update(paymentTransactions).set({ disputeStatus: d.status, updatedAt: now }).where(eq(paymentTransactions.id, txRow.id));
  }
  const changed = !existing || existing.status !== d.status;
  if (changed) {
    await tx.insert(auditLog).values({
      tenantId,
      actorType: "system",
      action: "payment.dispute",
      targetType: "payment",
      targetId: txRow.id,
      data: { status: d.status, disputeId: d.disputeId, amountCents: d.amountCents, reason: d.reason, bookingId: txRow.bookingId },
      createdAt: now,
    });
  }
  return existing ? (changed || existing.amountCents !== d.amountCents ? "updated" : "unchanged") : "inserted";
}

// ------------------------------------------------------------------ payout

async function applyPayout(tx: Tx, tenantId: string, p: PayoutInfo, observedAt: Date): Promise<LedgerOutcome> {
  const [existing] = await tx.select().from(payouts).where(eq(payouts.stripePayoutId, p.payoutId)).for("update").limit(1);
  if (existing && existing.tenantId !== tenantId) {
    console.warn(`[ledger] payout ${p.payoutId} belongs to another facility; not changed`);
    return "ignored";
  }
  if (existing && !isNewerSnapshot(observedAt, existing.stripeSyncedAt)) return "unchanged";
  const now = new Date();
  const values = {
    amountCents: p.amountCents,
    currency: p.currency.toLowerCase(),
    status: p.status,
    arrivalDate: p.arrivalDate,
    method: p.method,
    automatic: p.automatic,
    failureCode: p.failureCode,
    failureMessage: p.failureMessage,
    occurredAt: p.createdAt,
    stripeSyncedAt: observedAt,
    updatedAt: now,
  };
  if (!existing) {
    const [inserted] = await tx
      .insert(payouts)
      .values({ tenantId, stripePayoutId: p.payoutId, createdAt: now, ...values })
      .onConflictDoNothing({ target: payouts.stripePayoutId })
      .returning({ id: payouts.id });
    return inserted ? "inserted" : "ignored";
  }
  await tx.update(payouts).set(values).where(eq(payouts.id, existing.id));
  const changed =
    existing.status !== p.status ||
    existing.amountCents !== p.amountCents ||
    (existing.arrivalDate?.getTime() ?? null) !== (p.arrivalDate?.getTime() ?? null);
  return changed ? "updated" : "unchanged";
}
