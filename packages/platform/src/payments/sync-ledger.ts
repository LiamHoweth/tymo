import "server-only";
import type { Tx } from "@tymo/db";
import type { PaymentEvent } from "./types";

/**
 * STUB (owned by the ledger agent): apply account, payment, refund, dispute
 * and payout events to tenants / payment_transactions / payment_refunds /
 * payment_disputes / payouts for one tenant. Called by ./sync.ts inside the
 * event's transaction (system role, tenant already resolved).
 */
export async function applyLedgerEvent(
  tx: Tx,
  tenantId: string,
  event: Extract<PaymentEvent, { kind: "account" | "payment" | "refund" | "dispute" | "payout" }>,
): Promise<void> {
  void tx;
  void tenantId;
  void event;
  throw new Error("applyLedgerEvent is not implemented yet");
}
