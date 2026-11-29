import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "@tymo/db";
import { paymentRefunds, paymentTransactions } from "@tymo/db/schema";
import { applicationFeeRefundCents } from "./fees";
import type { LedgerStatus, RefundStatus } from "./types";

/** Same rule as ./sync.ts isNewerSnapshot (kept local: sync.ts imports this module through sync-ledger.ts). */
function isNewerSnapshot(incoming: Date, stored: Date | null | undefined): boolean {
  return !stored || incoming.getTime() >= stored.getTime();
}

/**
 * Tymo's payment ledger (payment_transactions, payment_refunds), written by
 * two sources that must agree:
 *
 *  - The booking engine, inside its own withTenant transaction, right after
 *    it moved money (hold, capture, cancel, refund). These writes carry
 *    known values, not a Stripe snapshot, so they leave stripe_synced_at
 *    alone (`observedAt: null`).
 *  - Stripe webhooks and reconciliation (./sync-ledger.ts, withSystem).
 *    These carry a snapshot instant; older snapshots never overwrite newer
 *    ones.
 *
 * Both go through the same merge rules: a status never regresses (a
 * succeeded payment never goes back to held or pending), and captured and
 * refunded amounts only grow. Ledger-owned columns are money and status;
 * kind, membership_id, customer_id, stripe_invoice_id and description
 * belong to whoever inserted the row (the memberships agent links invoice
 * payments) and are only filled when empty.
 *
 * Lock order, to keep the engine and webhooks from deadlocking: booking row
 * (FOR UPDATE) first, then the ledger row, then refund rows.
 */

export type LedgerRow = typeof paymentTransactions.$inferSelect;
export type RefundRow = typeof paymentRefunds.$inferSelect;
export type LedgerOutcome = "inserted" | "updated" | "unchanged" | "ignored" | "missing";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuidLike = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

/**
 * Whether a payment may move from one ledger status to another. Succeeded
 * is final; a released (canceled) payment can only turn out to have
 * succeeded; nothing goes back to pending once the card was held.
 */
export function canTransition(from: LedgerStatus, to: LedgerStatus): boolean {
  if (from === to) return true;
  switch (from) {
    case "succeeded":
      return false;
    case "canceled":
      return to === "succeeded";
    case "failed":
      // Membership invoices retry: a failed attempt can still succeed.
      return to === "requires_action" || to === "succeeded" || to === "canceled";
    case "authorized":
      return to === "succeeded" || to === "canceled" || to === "failed";
    case "requires_action":
      return to !== "pending";
    case "pending":
      return true;
  }
}

/** Money and status columns (owned by the ledger). Omitted fields keep the stored value. */
export interface LedgerPaymentPatch {
  status: LedgerStatus;
  currency?: string;
  amountCents?: number;
  amountCapturedCents?: number;
  amountRefundedCents?: number;
  applicationFeeCents?: number | null;
  applicationFeeRefundedCents?: number;
  stripeFeeCents?: number | null;
  netCents?: number | null;
  settlementCurrency?: string | null;
  cardBrand?: string | null;
  cardLast4?: string | null;
  receiptUrl?: string | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  disputeStatus?: string | null;
  stripeChargeId?: string | null;
  livemode?: boolean;
  /** When the payment happened (Stripe's created time, or now for engine writes). */
  occurredAt?: Date;
}

/** Columns set only when the row is created (or filled when still empty). */
export interface LedgerInsertFields {
  kind: "booking" | "membership";
  bookingId?: string | null;
  membershipId?: string | null;
  customerId?: string | null;
  description?: string | null;
  stripeInvoiceId?: string | null;
}

export interface UpsertLedgerArgs {
  tenantId: string;
  paymentIntentId: string;
  patch: LedgerPaymentPatch;
  insert: LedgerInsertFields;
  /** Stripe snapshot instant; null for engine writes (known values, not a snapshot). */
  observedAt: Date | null;
  /** Create the row when missing (default true). */
  create?: boolean;
  now?: Date;
}

export interface UpsertLedgerResult {
  outcome: LedgerOutcome;
  row: LedgerRow | null;
  before: LedgerRow | null;
}

async function selectByIntent(tx: Tx, paymentIntentId: string): Promise<LedgerRow | null> {
  const [row] = await tx
    .select()
    .from(paymentTransactions)
    .where(eq(paymentTransactions.stripePaymentIntentId, paymentIntentId))
    .for("update")
    .limit(1);
  return row ?? null;
}

/** The fields reconciliation compares to decide whether a row changed. */
export function ledgerFingerprint(r: LedgerRow): string {
  return JSON.stringify([
    r.status,
    r.amountCents,
    r.amountCapturedCents,
    r.amountRefundedCents,
    r.applicationFeeCents,
    r.applicationFeeRefundedCents,
    r.stripeFeeCents,
    r.netCents,
    r.disputeStatus,
    r.cardLast4,
    r.stripeChargeId,
    r.currency,
  ]);
}

const keep = <T>(incoming: T | undefined, stored: T): T => (incoming === undefined ? stored : incoming);
const fill = <T>(incoming: T | null | undefined, stored: T | null): T | null => (incoming === undefined || incoming === null ? stored : incoming);

/**
 * Insert or merge one payment by PaymentIntent id. A row that belongs to
 * another tenant is never touched ("ignored"). With `create: false` a
 * missing row stays missing ("missing").
 */
export async function upsertLedgerPayment(tx: Tx, args: UpsertLedgerArgs): Promise<UpsertLedgerResult> {
  const now = args.now ?? new Date();
  const { patch, insert } = args;
  let existing = await selectByIntent(tx, args.paymentIntentId);

  if (!existing) {
    if (args.create === false) return { outcome: "missing", row: null, before: null };
    if (!patch.currency || patch.amountCents === undefined) throw new Error("upsertLedgerPayment: currency and amount are required to create a row");
    const [inserted] = await tx
      .insert(paymentTransactions)
      .values({
        tenantId: args.tenantId,
        kind: insert.kind,
        bookingId: insert.bookingId ?? null,
        membershipId: insert.membershipId ?? null,
        customerId: insert.customerId ?? null,
        description: insert.description ?? null,
        stripeInvoiceId: insert.stripeInvoiceId ?? null,
        stripePaymentIntentId: args.paymentIntentId,
        status: patch.status,
        currency: patch.currency.toLowerCase(),
        amountCents: patch.amountCents,
        amountCapturedCents: patch.amountCapturedCents ?? 0,
        amountRefundedCents: patch.amountRefundedCents ?? 0,
        applicationFeeCents: patch.applicationFeeCents ?? null,
        applicationFeeRefundedCents: patch.applicationFeeRefundedCents ?? 0,
        stripeFeeCents: patch.stripeFeeCents ?? null,
        netCents: patch.netCents ?? null,
        settlementCurrency: patch.settlementCurrency ?? null,
        cardBrand: patch.cardBrand ?? null,
        cardLast4: patch.cardLast4 ?? null,
        receiptUrl: patch.receiptUrl ?? null,
        failureCode: patch.failureCode ?? null,
        failureMessage: patch.failureMessage ?? null,
        disputeStatus: patch.disputeStatus ?? null,
        stripeChargeId: patch.stripeChargeId ?? null,
        livemode: patch.livemode ?? false,
        occurredAt: patch.occurredAt ?? now,
        stripeSyncedAt: args.observedAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: paymentTransactions.stripePaymentIntentId })
      .returning();
    if (inserted) return { outcome: "inserted", row: inserted, before: null };
    // Someone else inserted it meanwhile (or it belongs to a tenant this
    // transaction can't see under RLS): merge into theirs, if visible.
    existing = await selectByIntent(tx, args.paymentIntentId);
    if (!existing) return { outcome: "ignored", row: null, before: null };
  }

  if (existing.tenantId !== args.tenantId) {
    console.warn(`[ledger] payment ${args.paymentIntentId} belongs to another facility; not changed`);
    return { outcome: "ignored", row: null, before: existing };
  }
  if (args.observedAt && !isNewerSnapshot(args.observedAt, existing.stripeSyncedAt)) {
    return { outcome: "unchanged", row: existing, before: existing };
  }

  const status = canTransition(existing.status, patch.status) ? patch.status : existing.status;
  const applicationFeeCents = fill(patch.applicationFeeCents, existing.applicationFeeCents);
  let feeRefunded = Math.max(existing.applicationFeeRefundedCents, patch.applicationFeeRefundedCents ?? 0);
  if (applicationFeeCents !== null) feeRefunded = Math.min(feeRefunded, applicationFeeCents);
  const failureCode = keep(patch.failureCode, existing.failureCode);
  const failureMessage = keep(patch.failureMessage, existing.failureMessage);
  const values = {
    status,
    amountCents: patch.amountCents ?? existing.amountCents,
    amountCapturedCents: Math.max(existing.amountCapturedCents, patch.amountCapturedCents ?? 0),
    amountRefundedCents: Math.max(existing.amountRefundedCents, patch.amountRefundedCents ?? 0),
    applicationFeeCents,
    applicationFeeRefundedCents: feeRefunded,
    stripeFeeCents: fill(patch.stripeFeeCents, existing.stripeFeeCents),
    netCents: fill(patch.netCents, existing.netCents),
    settlementCurrency: fill(patch.settlementCurrency, existing.settlementCurrency),
    cardBrand: fill(patch.cardBrand, existing.cardBrand),
    cardLast4: fill(patch.cardLast4, existing.cardLast4),
    receiptUrl: fill(patch.receiptUrl, existing.receiptUrl),
    failureCode: status === "succeeded" && patch.status !== "succeeded" ? existing.failureCode : failureCode,
    failureMessage: status === "succeeded" && patch.status !== "succeeded" ? existing.failureMessage : failureMessage,
    disputeStatus: fill(patch.disputeStatus, existing.disputeStatus),
    stripeChargeId: fill(patch.stripeChargeId, existing.stripeChargeId),
    livemode: patch.livemode ?? existing.livemode,
    // Stripe's created time is authoritative; engine writes keep the first time.
    occurredAt: args.observedAt && patch.occurredAt ? patch.occurredAt : existing.occurredAt,
    stripeSyncedAt: args.observedAt ?? existing.stripeSyncedAt,
    // Insert-owned columns: fill only when empty (the memberships agent's values win).
    bookingId: existing.bookingId ?? insert.bookingId ?? null,
    membershipId: existing.membershipId ?? insert.membershipId ?? null,
    customerId: existing.customerId ?? insert.customerId ?? null,
    description: existing.description ?? insert.description ?? null,
    stripeInvoiceId: existing.stripeInvoiceId ?? insert.stripeInvoiceId ?? null,
    updatedAt: now,
  };
  const [row] = await tx.update(paymentTransactions).set(values).where(eq(paymentTransactions.id, existing.id)).returning();
  const changed = ledgerFingerprint(row) !== ledgerFingerprint(existing);
  return { outcome: changed ? "updated" : "unchanged", row, before: existing };
}

// ------------------------------------------------------------------ refunds

const COUNTED: readonly RefundStatus[] = ["succeeded", "pending", "requires_action"];
const counts = (s: RefundStatus) => COUNTED.includes(s);

export interface UpsertRefundArgs {
  tenantId: string;
  transaction: LedgerRow;
  refundId: string;
  amountCents: number;
  currency: string;
  status: RefundStatus;
  reason?: string | null;
  failureReason?: string | null;
  initiatedByUserId?: string | null;
  occurredAt?: Date;
  /** Stripe snapshot instant; null for engine writes. */
  observedAt: Date | null;
  /** Tymo asked Stripe to return its fee in proportion (every refund made through Tymo). */
  returnsFee: boolean;
  now?: Date;
}

/**
 * Insert or merge one refund and fold it into its payment: refunded amount
 * = max(stored, sum of counted refunds); Tymo's fee returned grows by this
 * refund's share the first time it counts (full fee once fully refunded).
 * Returns the updated payment row.
 */
export async function upsertRefundAndApply(
  tx: Tx,
  args: UpsertRefundArgs,
): Promise<{ outcome: LedgerOutcome; transaction: LedgerRow; refund: RefundRow | null }> {
  const now = args.now ?? new Date();
  const select = async () => {
    const [r] = await tx.select().from(paymentRefunds).where(eq(paymentRefunds.stripeRefundId, args.refundId)).for("update").limit(1);
    return r ?? null;
  };
  let existing = await select();
  let refund: RefundRow | null = null;
  let newlyCounted = false;
  let outcome: LedgerOutcome = "unchanged";

  if (!existing) {
    const [inserted] = await tx
      .insert(paymentRefunds)
      .values({
        tenantId: args.tenantId,
        transactionId: args.transaction.id,
        stripeRefundId: args.refundId,
        amountCents: args.amountCents,
        currency: args.currency.toLowerCase(),
        status: args.status,
        reason: args.reason ?? null,
        failureReason: args.failureReason ?? null,
        initiatedByUserId: args.initiatedByUserId ?? null,
        occurredAt: args.occurredAt ?? now,
        stripeSyncedAt: args.observedAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: paymentRefunds.stripeRefundId })
      .returning();
    if (inserted) {
      refund = inserted;
      newlyCounted = counts(inserted.status);
      outcome = "inserted";
    } else {
      existing = await select();
      if (!existing) return { outcome: "ignored", transaction: args.transaction, refund: null };
    }
  }

  if (existing) {
    if (existing.tenantId !== args.tenantId) {
      console.warn(`[ledger] refund ${args.refundId} belongs to another facility; not changed`);
      return { outcome: "ignored", transaction: args.transaction, refund: null };
    }
    const stale = args.observedAt !== null && !isNewerSnapshot(args.observedAt, existing.stripeSyncedAt);
    // Engine writes know the refund went through; they never downgrade a Stripe status.
    const status: RefundStatus = stale
      ? existing.status
      : args.observedAt === null && existing.status === "succeeded"
        ? existing.status
        : args.status;
    const [updated] = await tx
      .update(paymentRefunds)
      .set({
        status,
        amountCents: stale ? existing.amountCents : args.amountCents,
        reason: existing.reason ?? args.reason ?? null,
        failureReason: stale ? existing.failureReason : (args.failureReason ?? existing.failureReason),
        initiatedByUserId: existing.initiatedByUserId ?? args.initiatedByUserId ?? null,
        transactionId: existing.transactionId ?? args.transaction.id,
        stripeSyncedAt: stale ? existing.stripeSyncedAt : (args.observedAt ?? existing.stripeSyncedAt),
        updatedAt: now,
      })
      .where(eq(paymentRefunds.id, existing.id))
      .returning();
    refund = updated;
    newlyCounted = !counts(existing.status) && counts(updated.status);
    outcome = updated.status !== existing.status || updated.amountCents !== existing.amountCents ? "updated" : "unchanged";
  }

  const transaction = await foldRefunds(tx, args.transaction, {
    newlyCountedCents: newlyCounted && refund ? refund.amountCents : 0,
    returnsFee: args.returnsFee || !!refund?.initiatedByUserId,
    now,
  });
  return { outcome, transaction, refund };
}

/** Recompute a payment's refunded amount (and Tymo's returned fee) from its refund rows. */
async function foldRefunds(
  tx: Tx,
  txRow: LedgerRow,
  opts: { newlyCountedCents: number; returnsFee: boolean; now: Date },
): Promise<LedgerRow> {
  const [sum] = await tx
    .select({ n: sql<number>`coalesce(sum(${paymentRefunds.amountCents}), 0)::int` })
    .from(paymentRefunds)
    .where(and(eq(paymentRefunds.transactionId, txRow.id), inArray(paymentRefunds.status, [...COUNTED])));
  const refunded = Math.max(txRow.amountRefundedCents, Number(sum?.n ?? 0));
  const fee = txRow.applicationFeeCents ?? 0;
  const base = txRow.amountCapturedCents > 0 ? txRow.amountCapturedCents : txRow.amountCents;
  let feeRefunded = txRow.applicationFeeRefundedCents;
  if (opts.returnsFee && opts.newlyCountedCents > 0 && fee > 0 && base > 0) {
    feeRefunded = refunded >= base ? fee : feeRefunded + applicationFeeRefundCents(opts.newlyCountedCents, base, fee);
  }
  feeRefunded = Math.min(Math.max(feeRefunded, 0), fee || feeRefunded);
  if (refunded === txRow.amountRefundedCents && feeRefunded === txRow.applicationFeeRefundedCents) return txRow;
  const [row] = await tx
    .update(paymentTransactions)
    .set({ amountRefundedCents: refunded, applicationFeeRefundedCents: feeRefunded, updatedAt: opts.now })
    .where(eq(paymentTransactions.id, txRow.id))
    .returning();
  return row;
}

// ------------------------------------------------------- booking engine API

export interface BookingPaymentRecord {
  tenantId: string;
  bookingId: string;
  customerId: string | null;
  paymentIntentId: string;
  status: LedgerStatus;
  currency: string;
  amountCents: number;
  amountCapturedCents?: number;
  applicationFeeCents?: number | null;
  cardBrand?: string | null;
  cardLast4?: string | null;
  description?: string | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  livemode?: boolean;
  now?: Date;
}

/**
 * Record what the booking engine just did to a booking's payment (inside
 * its withTenant transaction, with values it already knows). Creates the
 * ledger row on first use; later calls merge without regressing status.
 */
export async function recordBookingPayment(tx: Tx, r: BookingPaymentRecord): Promise<LedgerRow | null> {
  const now = r.now ?? new Date();
  const res = await upsertLedgerPayment(tx, {
    tenantId: r.tenantId,
    paymentIntentId: r.paymentIntentId,
    observedAt: null,
    now,
    insert: { kind: "booking", bookingId: r.bookingId, customerId: r.customerId, description: r.description ?? null },
    patch: {
      status: r.status,
      currency: r.currency,
      amountCents: r.amountCents,
      ...(r.amountCapturedCents !== undefined ? { amountCapturedCents: r.amountCapturedCents } : {}),
      ...(r.applicationFeeCents !== undefined ? { applicationFeeCents: r.applicationFeeCents } : {}),
      ...(r.cardBrand !== undefined ? { cardBrand: r.cardBrand } : {}),
      ...(r.cardLast4 !== undefined ? { cardLast4: r.cardLast4 } : {}),
      ...(r.failureCode !== undefined ? { failureCode: r.failureCode } : {}),
      ...(r.failureMessage !== undefined ? { failureMessage: r.failureMessage } : {}),
      ...(r.livemode !== undefined ? { livemode: r.livemode } : {}),
      occurredAt: now,
    },
  });
  return res.row;
}

/** A hold was released (decline, expiry, abandoned checkout): mark an existing ledger row canceled. Never creates one. */
export async function recordPaymentCanceled(tx: Tx, tenantId: string, paymentIntentId: string | null, now = new Date()): Promise<void> {
  if (!paymentIntentId) return;
  await upsertLedgerPayment(tx, {
    tenantId,
    paymentIntentId,
    observedAt: null,
    create: false,
    now,
    insert: { kind: "booking" },
    patch: { status: "canceled" },
  });
}

export interface RefundRecord {
  tenantId: string;
  paymentIntentId: string;
  refundId: string;
  amountCents: number;
  currency: string;
  /** Staff member who refunded in Tymo; null for a customer's own cancellation. */
  initiatedByUserId: string | null;
  reason?: string | null;
  now?: Date;
}

/**
 * Record a refund Tymo just made (refund_application_fee was true). The
 * payment's ledger row must exist; call recordBookingPayment first for
 * bookings that predate the ledger. Returns the updated payment row, or
 * null when no ledger row was found.
 */
export async function recordRefund(tx: Tx, r: RefundRecord): Promise<LedgerRow | null> {
  const now = r.now ?? new Date();
  const txRow = await selectByIntent(tx, r.paymentIntentId);
  if (!txRow || txRow.tenantId !== r.tenantId) {
    console.warn(`[ledger] refund ${r.refundId}: no ledger row for ${r.paymentIntentId}`);
    return null;
  }
  const res = await upsertRefundAndApply(tx, {
    tenantId: r.tenantId,
    transaction: txRow,
    refundId: r.refundId,
    amountCents: r.amountCents,
    currency: r.currency,
    status: "succeeded",
    reason: r.reason ?? null,
    initiatedByUserId: r.initiatedByUserId,
    occurredAt: now,
    observedAt: null,
    returnsFee: true,
    now,
  });
  return res.transaction;
}
