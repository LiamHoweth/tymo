import Stripe from "stripe";

/** Thrown when a webhook request isn't provably from Stripe. */
export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

/** Stripe's recommended replay window: reject signatures older than five minutes. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * Verify a Stripe webhook against the endpoint signing secret(s) and parse
 * it. Needs the raw request body exactly as received (no JSON round trip).
 * Several secrets let the Connect endpoint, an optional platform endpoint
 * and a secret being rolled all verify; the first that matches wins.
 * Throws WebhookVerificationError when no secret is configured, the header
 * is missing, no secret's signature matches (or the timestamp is outside
 * the tolerance), or the signed body isn't JSON. Messages never include the
 * body, the header or a secret.
 */
export function verifyStripeWebhook(rawBody: string, signature: string | null, secrets: string | string[]): Stripe.Event {
  const candidates = (Array.isArray(secrets) ? secrets : [secrets]).map((s) => s.trim()).filter(Boolean);
  if (candidates.length === 0) throw new WebhookVerificationError("STRIPE_WEBHOOK_SECRET is not set.");
  if (!signature) throw new WebhookVerificationError("Missing Stripe-Signature header.");
  let lastReason = "Invalid Stripe signature.";
  for (const secret of candidates) {
    try {
      return Stripe.webhooks.constructEvent(rawBody, signature, secret, WEBHOOK_TOLERANCE_SECONDS);
    } catch (err) {
      if (isSignatureError(err)) {
        lastReason = err instanceof Error && err.message ? err.message : lastReason;
        continue;
      }
      // The signature checked out but the body didn't parse; another secret won't help.
      throw new WebhookVerificationError("Webhook body is not valid JSON.");
    }
  }
  throw new WebhookVerificationError(lastReason);
}

function isSignatureError(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { type?: unknown }).type === "StripeSignatureVerificationError";
}

/** The connected account an event is about: Connect events carry `account`; account.updated also has it as the object id. */
export function eventAccountId(event: Stripe.Event): string | null {
  if (event.account) return event.account;
  if (event.type === "account.updated") return event.data.object.id;
  return null;
}
