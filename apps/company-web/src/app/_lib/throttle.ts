import "server-only";
import { rateLimit } from "@tymo/platform/security/rate-limit-remote";
import { getClientKey } from "./client-key";

/** Per-caller limits for public server actions. Keys read "<scope>:ip:<address>". */
export const LIMITS = {
  checkoutStart: { scope: "checkout-start", limit: 20, windowSeconds: 600 },
  checkoutSend: { scope: "checkout-send", limit: 10, windowSeconds: 600 },
  membershipPortal: { scope: "membership-portal", limit: 20, windowSeconds: 600 },
  fakeCheckout: { scope: "fake-checkout-pay", limit: 30, windowSeconds: 600 },
} as const;

/**
 * True when this caller may go ahead. Like rateLimit itself, this fails
 * open if the limiter is unreachable: a broken limiter must not stop
 * renters from booking.
 */
export async function withinLimit(rule: (typeof LIMITS)[keyof typeof LIMITS]): Promise<boolean> {
  try {
    const result = await rateLimit(`${rule.scope}:${await getClientKey()}`, {
      limit: rule.limit,
      windowSeconds: rule.windowSeconds,
    });
    return result.ok;
  } catch (error) {
    console.error(`[rate-limit] ${rule.scope} check failed; allowing`, error);
    return true;
  }
}
