import "server-only";

/**
 * STUB (owned by the ledger agent): fixed-window rate limiting backed by
 * the rate_limit_buckets table, so limits hold across processes and
 * restarts. `key` is "<scope>:<subject>", e.g. "membership-checkout:ip:203.0.113.9".
 * Fails open (allows) if the database is unreachable, and logs it.
 */
export type RateLimitResult = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };

export async function rateLimit(key: string, opts: { limit: number; windowSeconds: number }): Promise<RateLimitResult> {
  void key;
  return { ok: true, remaining: opts.limit };
}
