import "server-only";
import type Stripe from "stripe";
import { toPaymentEvent } from "./stripe-events";
import { applyPaymentEvents } from "./sync";

export { verifyStripeWebhook, WebhookVerificationError } from "./webhook-verify";

export type StripeEventOutcome = "applied" | "duplicate" | "ignored";

/**
 * Apply one verified Stripe event: re-read the object from Stripe and map
 * it (./stripe-events.ts), then hand it to the sync layer (./sync.ts),
 * which records the event id once and applies it in the same transaction.
 * A failure anywhere throws so the route answers 500 and Stripe retries;
 * duplicate deliveries come back as { duplicate: true }.
 */
export async function processStripeEvent(event: Stripe.Event): Promise<{ duplicate: boolean; outcome: StripeEventOutcome }> {
  const paymentEvent = await toPaymentEvent(event);
  const report = await applyPaymentEvents([paymentEvent]);
  const outcome: StripeEventOutcome = report.duplicates > 0 ? "duplicate" : report.applied > 0 ? "applied" : "ignored";
  return { duplicate: outcome === "duplicate", outcome };
}
