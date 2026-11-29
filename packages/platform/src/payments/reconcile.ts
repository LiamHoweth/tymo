import "server-only";
import { eq } from "drizzle-orm";
import { withSystem } from "@tymo/db";
import { auditLog, paymentTransactions, tenants } from "@tymo/db/schema";
import { refreshConnectStatus } from "./connect";
import { getPaymentProvider } from "./index";
import type { LedgerRow } from "./ledger";
import { applyLedgerEventWithOutcome } from "./sync-ledger";
import type { PaymentDetails, PaymentEvent, PayoutInfo } from "./types";

/**
 * Reconciliation: re-read one facility's recent payments and payouts from
 * Stripe and apply them as fresh snapshots through the same appliers the
 * webhooks use (snapshot-guarded and idempotent). Catches missed or failed
 * webhooks. No stripe_events rows are written: these are reads, not
 * events. Fake payments mode has nothing to reconcile.
 */
export interface ReconcileReport {
  /** Stripe objects examined (payments + payouts). */
  checked: number;
  inserted: number;
  updated: number;
  /** Plain-words notes on what differed, e.g. "pi_123: Held in Tymo, Paid in Stripe". */
  discrepancies: string[];
}

const DAY_MS = 24 * 3600 * 1000;
const PAYMENT_LIMIT = 100;
const PAYOUT_LIMIT = 50;
const MAX_NOTES = 50;

const STATUS_WORDS: Record<string, string> = {
  pending: "Pending",
  requires_action: "Pending",
  authorized: "Held",
  succeeded: "Paid",
  failed: "Failed",
  canceled: "Released",
};

export async function reconcileTenant(tenantId: string, opts: { since?: Date } = {}): Promise<ReconcileReport> {
  const report: ReconcileReport = { checked: 0, inserted: 0, updated: 0, discrepancies: [] };
  const provider = await getPaymentProvider();
  if (provider.mode !== "stripe") return report;

  const [tenant] = await withSystem((tx) =>
    tx.select({ id: tenants.id, stripeAccountId: tenants.stripeAccountId }).from(tenants).where(eq(tenants.id, tenantId)).limit(1),
  );
  if (!tenant?.stripeAccountId) return report;
  const stripeAccountId = tenant.stripeAccountId;
  const now = new Date();
  const since = opts.since ?? new Date(now.getTime() - 30 * DAY_MS);

  const payments: PaymentDetails[] = await provider.listPayments({ stripeAccountId, createdAfter: since, limit: PAYMENT_LIMIT });
  const payoutList: PayoutInfo[] = await provider.listPayouts({ stripeAccountId, limit: PAYOUT_LIMIT });
  const note = (text: string) => {
    if (report.discrepancies.length < MAX_NOTES) report.discrepancies.push(text);
  };

  for (const payment of payments) {
    report.checked++;
    const event = snapshotEvent(stripeAccountId, now, { kind: "payment", payment }, `reconcile:${payment.paymentIntentId}`);
    // One transaction per object: one bad row never blocks the rest.
    const result = await withSystem(async (tx) => {
      const [before] = await tx
        .select()
        .from(paymentTransactions)
        .where(eq(paymentTransactions.stripePaymentIntentId, payment.paymentIntentId))
        .limit(1);
      const outcome = await applyLedgerEventWithOutcome(tx, tenantId, event);
      const [after] = await tx
        .select()
        .from(paymentTransactions)
        .where(eq(paymentTransactions.stripePaymentIntentId, payment.paymentIntentId))
        .limit(1);
      return { outcome, before: before as LedgerRow | undefined, after: after as LedgerRow | undefined };
    }).catch((err: unknown) => {
      note(`${payment.paymentIntentId}: could not be checked (${err instanceof Error ? err.message : String(err)})`);
      return null;
    });
    if (!result) continue;
    if (result.outcome === "inserted") {
      report.inserted++;
      note(`${payment.paymentIntentId}: missing in Tymo, added (${STATUS_WORDS[payment.status] ?? payment.status} in Stripe)`);
    } else if (result.outcome === "updated" && result.before && result.after) {
      report.updated++;
      const diffs = describeDiff(result.before, result.after);
      note(`${payment.paymentIntentId}: ${diffs.length ? diffs.join(", ") : "details updated"}`);
    }
    if (result.after && result.after.tenantId === tenantId && result.after.status !== payment.status) {
      // A status that may not move backwards (e.g. Paid in Tymo, Released in Stripe): flag it for a person.
      note(
        `${payment.paymentIntentId}: ${STATUS_WORDS[result.after.status]} in Tymo but ${STATUS_WORDS[payment.status] ?? payment.status} in Stripe; check the Stripe Dashboard`,
      );
    }
  }

  for (const payout of payoutList) {
    report.checked++;
    const event = snapshotEvent(stripeAccountId, now, { kind: "payout", payout }, `reconcile:${payout.payoutId}`);
    const outcome = await withSystem((tx) => applyLedgerEventWithOutcome(tx, tenantId, event)).catch((err: unknown) => {
      note(`${payout.payoutId}: could not be checked (${err instanceof Error ? err.message : String(err)})`);
      return null;
    });
    if (outcome === "inserted") report.inserted++;
    else if (outcome === "updated") report.updated++;
  }

  try {
    await refreshConnectStatus(tenantId);
  } catch (err) {
    note(`Account status could not be refreshed (${err instanceof Error ? err.message : String(err)})`);
  }

  await withSystem((tx) =>
    tx.insert(auditLog).values({
      tenantId,
      actorType: "system",
      action: "payment.reconcile",
      targetType: "tenant",
      targetId: tenantId,
      data: {
        checked: report.checked,
        inserted: report.inserted,
        updated: report.updated,
        discrepancies: report.discrepancies.slice(0, 20),
        since: since.toISOString(),
      },
      createdAt: new Date(),
    }),
  );
  return report;
}

function snapshotEvent(
  accountId: string,
  observedAt: Date,
  body: { kind: "payment"; payment: PaymentDetails } | { kind: "payout"; payout: PayoutInfo },
  eventId: string,
): Extract<PaymentEvent, { kind: "payment" | "payout" }> {
  const base = { eventId, sourceType: "reconcile", accountId, observedAt };
  if (body.kind === "payment") return { ...base, livemode: body.payment.livemode, kind: "payment", payment: body.payment };
  return { ...base, livemode: false, kind: "payout", payout: body.payout };
}

function describeDiff(before: LedgerRow, after: LedgerRow): string[] {
  const out: string[] = [];
  if (before.status !== after.status) out.push(`${STATUS_WORDS[before.status]} in Tymo, ${STATUS_WORDS[after.status]} in Stripe`);
  if (before.amountCapturedCents !== after.amountCapturedCents) out.push(`captured ${before.amountCapturedCents} -> ${after.amountCapturedCents}`);
  if (before.amountRefundedCents !== after.amountRefundedCents) out.push(`refunded ${before.amountRefundedCents} -> ${after.amountRefundedCents}`);
  if (before.disputeStatus !== after.disputeStatus) out.push(`dispute ${before.disputeStatus ?? "none"} -> ${after.disputeStatus ?? "none"}`);
  if (before.stripeFeeCents !== after.stripeFeeCents) out.push("Stripe fee reported");
  return out;
}
