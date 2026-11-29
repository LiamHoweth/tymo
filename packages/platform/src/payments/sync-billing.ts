import "server-only";
import type { Tx } from "@tymo/db";
import type { PaymentEvent } from "./types";

/**
 * STUB (owned by the memberships agent): apply checkout, subscription and
 * invoice events to memberships (and link membership invoice payments in
 * payment_transactions) for one tenant. Called by ./sync.ts inside the
 * event's transaction (system role, tenant already resolved).
 */
export async function applyBillingEvent(
  tx: Tx,
  tenantId: string,
  event: Extract<PaymentEvent, { kind: "checkout" | "subscription" | "invoice" }>,
): Promise<void> {
  void tx;
  void tenantId;
  void event;
  throw new Error("applyBillingEvent is not implemented yet");
}
