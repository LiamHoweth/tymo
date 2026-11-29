import "server-only";
import Stripe from "stripe";
import { env, stripeKeyMode } from "@tymo/shared/env";

/**
 * Pinned Stripe API version: the one the installed SDK (stripe@23.2.0) was
 * generated against, so request and response shapes match its types.
 * Bump it together with the package.
 */
export const STRIPE_API_VERSION = "2026-11-18.endive" as const satisfies typeof Stripe.API_VERSION;

/** Thrown when the configured key must not be used. The message never contains the key. */
export class StripeKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeKeyError";
  }
}

/**
 * Refuse keys Tymo must not use: unset, not a secret/restricted key
 * (a publishable pk_ key or a typo), or a live key without the explicit
 * TYMO_ALLOW_LIVE_PAYMENTS=1 opt-in. Returns the key's mode.
 */
export function assertUsableStripeKey(key: string, opts: { liveEnabled: boolean }): "test" | "live" {
  if (!key) throw new StripeKeyError("STRIPE_SECRET_KEY is not set; Stripe payments are unavailable.");
  const mode = stripeKeyMode(key);
  if (!mode) {
    throw new StripeKeyError("STRIPE_SECRET_KEY is not a Stripe secret key (expected sk_test_, rk_test_, sk_live_ or rk_live_).");
  }
  if (mode === "live" && !opts.liveEnabled) {
    throw new StripeKeyError(
      "STRIPE_SECRET_KEY is a live key but live payments are not enabled (set TYMO_ALLOW_LIVE_PAYMENTS=1 on purpose to charge real cards).",
    );
  }
  return mode;
}

/** A configured client for `key` after the checks above (scripts use this; the app uses getStripe). */
export function createStripeClient(key: string, opts: { liveEnabled: boolean }): Stripe {
  assertUsableStripeKey(key, opts);
  return new Stripe(key, {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 2,
    timeout: 20_000,
    appInfo: { name: "Tymo" },
  });
}

const globalForStripe = globalThis as unknown as { __tymoStripe?: { key: string; client: Stripe } };

/** Shared Stripe client (one per process; survives dev hot reloads). */
export function getStripe(): Stripe {
  const key = env.stripeSecretKey;
  const cached = globalForStripe.__tymoStripe;
  if (cached && cached.key === key) return cached.client;
  const client = createStripeClient(key, { liveEnabled: env.stripeLiveEnabled });
  globalForStripe.__tymoStripe = { key, client };
  return client;
}

/**
 * Strip anything that looks like a Stripe key or webhook secret from text
 * headed for a log line (Stripe error messages can echo a redacted key).
 */
export function redactSecrets(text: string): string {
  return text.replace(/\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9*]+/g, "[redacted key]").replace(/\bwhsec_[A-Za-z0-9*]+/g, "[redacted secret]");
}
