/**
 * Create (or rotate) Tymo's Connect webhook endpoint in Stripe TEST mode and
 * print ONLY its signing secret to stdout, so it can be piped straight into
 * Railway without anyone seeing it. Everything else goes to stderr.
 *
 * Runs inside the Tymo services container, which already has
 * STRIPE_SECRET_KEY (so the key never leaves Railway):
 *
 *   railway ssh -p <Tymo> -s tymo-services -e staging -- \
 *     "cd /app && npm run -s stripe:webhook -- https://<tymo-services>/api/stripe/webhook" \
 *   | railway variable set STRIPE_WEBHOOK_SECRET --stdin -p <Tymo> -s tymo-services -e staging
 *
 * Refuses live keys. An existing endpoint with the same URL is deleted and
 * recreated (Stripe only reveals a secret at creation), which is also how
 * you rotate it. Listens to connected-account events with the pinned API
 * version and exactly the events the webhook route handles.
 */
import { STRIPE_WEBHOOK_EVENTS } from "../src/payments/stripe-events";
import { STRIPE_API_VERSION, assertUsableStripeKey, createStripeClient } from "../src/payments/stripe-client";

async function main() {
  const url = process.argv[2];
  if (!url || !/^https:\/\/[^\s]+\/api\/stripe\/webhook$/.test(url)) {
    throw new Error("usage: stripe:webhook -- https://<tymo-services host>/api/stripe/webhook");
  }
  const key = process.env.STRIPE_SECRET_KEY ?? "";
  if (assertUsableStripeKey(key, { liveEnabled: false }) !== "test") throw new Error("Refusing: STRIPE_SECRET_KEY must be a test-mode key (sk_test_/rk_test_).");
  const stripe = createStripeClient(key, { liveEnabled: false });

  for await (const ep of stripe.webhookEndpoints.list({ limit: 100 })) {
    if (ep.url === url) {
      await stripe.webhookEndpoints.del(ep.id);
      console.error(`Deleted the previous endpoint for this URL (${ep.id}).`);
    }
  }
  const created = await stripe.webhookEndpoints.create({
    url,
    connect: true,
    api_version: STRIPE_API_VERSION,
    enabled_events: [...STRIPE_WEBHOOK_EVENTS] as never,
    description: "Tymo services: connected account events (test mode)",
  });
  console.error(`Created ${created.id}: ${STRIPE_WEBHOOK_EVENTS.length} events, API ${STRIPE_API_VERSION}, connect=true.`);
  if (!created.secret) throw new Error("Stripe returned no signing secret.");
  process.stdout.write(created.secret);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
