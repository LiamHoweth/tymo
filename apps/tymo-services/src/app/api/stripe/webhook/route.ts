import type Stripe from "stripe";
import { env } from "@tymo/shared/env";
import { redactSecrets } from "@tymo/platform/payments/stripe-client";
import { processStripeEvent, verifyStripeWebhook } from "@tymo/platform/payments/webhook";

/**
 * Stripe webhook endpoint (subscribe it to "events on connected accounts";
 * see STRIPE_WEBHOOK_EVENTS in packages/platform/src/payments/stripe-events.ts).
 *
 *  - 503 when no signing secret is configured (Stripe retries later).
 *  - 413 for bodies over 1 MB (Stripe events are far smaller).
 *  - 400 when the signature doesn't verify against any STRIPE_WEBHOOK_SECRET.
 *  - 200 { received: true, duplicate } once the event is applied (or was already).
 *  - 500 when applying fails, so Stripe redelivers; nothing was recorded.
 *
 * Log lines are one line each and carry event type, id and account only:
 * never the payload, customer details or secrets.
 */

const MAX_BODY_BYTES = 1024 * 1024;

export async function POST(request: Request): Promise<Response> {
  const secrets = env.stripeWebhookSecrets;
  if (secrets.length === 0) {
    console.error("[stripe] webhook rejected: STRIPE_WEBHOOK_SECRET is not set");
    return Response.json({ error: "Webhooks are not configured" }, { status: 503 });
  }

  const rawBody = await readLimitedBody(request, MAX_BODY_BYTES);
  if (rawBody === null) {
    console.warn("[stripe] webhook rejected: body over 1 MB");
    return Response.json({ error: "Payload too large" }, { status: 413 });
  }

  let event: Stripe.Event;
  try {
    event = verifyStripeWebhook(rawBody, request.headers.get("stripe-signature"), secrets);
  } catch (err) {
    console.warn(`[stripe] webhook rejected: ${logSafe(err)}`);
    return Response.json({ error: "Invalid signature" }, { status: 400 });
  }

  const where = `${event.type} ${event.id}${event.account ? ` account=${event.account}` : ""}`;
  try {
    const { duplicate, outcome } = await processStripeEvent(event);
    console.info(`[stripe] ${where} ${outcome ?? (duplicate ? "duplicate" : "applied")}`);
    return Response.json({ received: true, duplicate });
  } catch (err) {
    // 500 makes Stripe retry; the event record rolled back with the failure.
    console.error(`[stripe] ${where} failed: ${logSafe(err)}`);
    return Response.json({ error: "Processing failed" }, { status: 500 });
  }
}

/** The body as text, or null once it passes `limit` bytes (stops reading there). */
async function readLimitedBody(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** Error name/code/message on one line, secrets redacted, length capped. */
function logSafe(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  const code = (err as { code?: unknown }).code;
  const text = `${err.name}${typeof code === "string" && code ? ` (${code})` : ""}: ${err.message}`;
  return redactSecrets(text.replace(/\s+/g, " ")).slice(0, 300);
}
