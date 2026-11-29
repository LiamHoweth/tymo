/**
 * Tymo's platform fee. The rate is a business decision, not a constant:
 * per-facility `tenants.platform_fee_bps` wins, else TYMO_FEE_BPS, else 0
 * outside development (see docs/payments/BUSINESS_DECISIONS.md). All math
 * is integer minor units, rounded half up.
 */

/** Highest fee Tymo will ever apply: 20% (guards against a typo like 2000 meaning 2%). */
export const MAX_FEE_BPS = 2_000;

export function isValidFeeBps(bps: unknown): bps is number {
  return typeof bps === "number" && Number.isInteger(bps) && bps >= 0 && bps <= MAX_FEE_BPS;
}

/** Effective fee rate for a facility: tenant override, else the platform default. Invalid values fall back to 0. */
export function resolveFeeBps(tenantFeeBps: number | null | undefined, defaultFeeBps: number): number {
  if (tenantFeeBps !== null && tenantFeeBps !== undefined) return isValidFeeBps(tenantFeeBps) ? tenantFeeBps : 0;
  return isValidFeeBps(defaultFeeBps) ? defaultFeeBps : 0;
}

/** Tymo's application fee in minor units: amount × bps / 10,000, rounded half up. */
export function applicationFeeCents(amountCents: number, feeBps: number): number {
  return Math.floor((amountCents * feeBps + 5_000) / 10_000);
}

/**
 * Application fee for a one-time payment: percentage plus an optional fixed
 * part, never more than the amount itself and never negative.
 */
export function platformFeeCents(amountCents: number, feeBps: number, fixedCents = 0): number {
  if (amountCents <= 0) return 0;
  const fee = applicationFeeCents(amountCents, feeBps) + Math.max(0, Math.floor(fixedCents));
  return Math.min(fee, amountCents);
}

/** Subscriptions take a percent with up to two decimals: 200 bps -> 2, 275 bps -> 2.75. */
export function applicationFeePercent(feeBps: number): number {
  return Math.round(feeBps) / 100;
}

/** Tymo fee to return on a (partial) refund, in proportion to the amount refunded. */
export function applicationFeeRefundCents(refundCents: number, amountCents: number, feeCents: number): number {
  if (amountCents <= 0) return 0;
  return Math.floor((refundCents * feeCents * 2 + amountCents) / (2 * amountCents));
}

/** Stripe's standard US card fee, for owner-facing estimates only (2.9% + 30¢). */
export function estimatedStripeFeeCents(amountCents: number): number {
  return Math.floor((amountCents * 290 + 5_000) / 10_000) + 30;
}
