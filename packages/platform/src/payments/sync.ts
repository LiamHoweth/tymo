import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { withSystem, type Tx } from "@tymo/db";
import { stripeEvents, tenants } from "@tymo/db/schema";
import { applyBillingEvent } from "./sync-billing";
import { applyLedgerEvent } from "./sync-ledger";
import type { PaymentEvent } from "./types";

/**
 * Apply normalized provider events (from Stripe webhooks via
 * ./stripe-events.ts, from reconciliation, or from the fake provider) to
 * Tymo's database.
 *
 * Guarantees:
 *  - Exactly-once per event id: stripe_events records the id and only the
 *    delivery that flips processed_at applies it. Duplicate deliveries are
 *    reported and skipped.
 *  - All-or-nothing per event: recording and applying share one
 *    transaction, so a failure rolls the record back and Stripe's retry (or
 *    the next reconciliation) applies it again.
 *  - Tenant scoping: an event belongs to the facility whose
 *    tenants.stripe_account_id matches event.accountId; events for unknown
 *    accounts are recorded and ignored.
 *  - Out-of-order safety lives in the appliers: each row keeps the
 *    stripe_synced_at of the snapshot it holds and ignores older snapshots.
 */
export interface ApplyReport {
  applied: number;
  duplicates: number;
  ignored: number;
}

export async function applyPaymentEvents(events: PaymentEvent[]): Promise<ApplyReport> {
  const report: ApplyReport = { applied: 0, duplicates: 0, ignored: 0 };
  for (const event of events) {
    const outcome = await applyPaymentEvent(event);
    report[outcome] += 1;
  }
  return report;
}

/** Apply one event in its own transaction. */
export async function applyPaymentEvent(event: PaymentEvent): Promise<keyof ApplyReport> {
  return withSystem(async (tx) => {
    const claimed = await claimEvent(tx, event);
    if (!claimed) return "duplicates";
    if (event.kind === "ignored") return "ignored";
    const tenantId = event.accountId ? await tenantIdForAccount(tx, event.accountId) : null;
    if (!tenantId) {
      if (event.kind !== "account") console.warn(`[payments] ${event.sourceType} ${event.eventId}: no facility for account ${event.accountId ?? "(none)"}`);
      // account.updated for an account we don't know yet is harmless to skip.
      return "ignored";
    }
    switch (event.kind) {
      case "checkout":
      case "subscription":
      case "invoice":
        await applyBillingEvent(tx, tenantId, event);
        break;
      default:
        await applyLedgerEvent(tx, tenantId, event);
    }
    return "applied";
  });
}

/** Record the event id once; true only for the delivery that gets to process it. */
async function claimEvent(tx: Tx, event: PaymentEvent): Promise<boolean> {
  await tx
    .insert(stripeEvents)
    .values({
      id: event.eventId,
      type: event.sourceType,
      accountId: event.accountId,
      eventCreatedAt: event.observedAt,
      livemode: event.livemode,
      objectId: objectIdOf(event),
    })
    .onConflictDoNothing({ target: stripeEvents.id });
  const claimed = await tx
    .update(stripeEvents)
    .set({ processedAt: new Date() })
    .where(and(eq(stripeEvents.id, event.eventId), isNull(stripeEvents.processedAt)))
    .returning({ id: stripeEvents.id });
  return claimed.length > 0;
}

/** The facility that owns a connected account (tenants has no RLS; system lookup). */
export async function tenantIdForAccount(tx: Tx, accountId: string): Promise<string | null> {
  const [row] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.stripeAccountId, accountId)).limit(1);
  return row?.id ?? null;
}

function objectIdOf(event: PaymentEvent): string | null {
  switch (event.kind) {
    case "account":
      return event.account.accountId;
    case "payment":
      return event.payment.paymentIntentId;
    case "refund":
      return event.refund.refundId;
    case "dispute":
      return event.dispute.disputeId;
    case "payout":
      return event.payout.payoutId;
    case "checkout":
      return event.session.sessionId;
    case "subscription":
      return event.subscription.subscriptionId;
    case "invoice":
      return event.invoice.invoiceId;
    default:
      return null;
  }
}

/**
 * True when `incoming` is at least as new as the snapshot a row already
 * holds. Appliers call this before overwriting a row (null = never synced).
 */
export function isNewerSnapshot(incoming: Date, stored: Date | null | undefined): boolean {
  return !stored || incoming.getTime() >= stored.getTime();
}
