import "server-only";
import { lt, sql } from "drizzle-orm";
import { withSystem } from "@tymo/db";
import { rateLimitBuckets } from "@tymo/db/schema";

/**
 * Fixed-window rate limiting backed by the rate_limit_buckets table, so
 * limits hold across processes and restarts. `key` is "<scope>:<subject>",
 * e.g. "membership-checkout:ip:203.0.113.9". Each call counts one hit in
 * the current window (window_start = floor(now / window)).
 *
 * Fails open (allows) if the database errors, and logs it: a broken limiter
 * must never take checkout or refunds down with it.
 *
 * Runs its own withSystem transaction: call it before (never inside)
 * withTenant/withSystem.
 */
export type RateLimitResult = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };

const DAY_MS = 24 * 3600 * 1000;
/** Prune old buckets about once every this many calls per process. */
const PRUNE_EVERY = 200;
let callsSincePrune = 0;

export async function rateLimit(key: string, opts: { limit: number; windowSeconds: number }): Promise<RateLimitResult> {
  const limit = Math.max(0, Math.floor(opts.limit));
  const windowMs = Math.max(1, Math.floor(opts.windowSeconds)) * 1000;
  const nowMs = Date.now();
  const windowStart = new Date(Math.floor(nowMs / windowMs) * windowMs);
  const prune = ++callsSincePrune >= PRUNE_EVERY;
  if (prune) callsSincePrune = 0;
  let count: number;
  try {
    count = await withSystem(async (tx) => {
      const [row] = await tx
        .insert(rateLimitBuckets)
        .values({ key, windowStart, count: 1 })
        .onConflictDoUpdate({
          target: [rateLimitBuckets.key, rateLimitBuckets.windowStart],
          set: { count: sql`${rateLimitBuckets.count} + 1` },
        })
        .returning({ count: rateLimitBuckets.count });
      if (prune) await tx.delete(rateLimitBuckets).where(lt(rateLimitBuckets.windowStart, new Date(nowMs - DAY_MS)));
      return Number(row?.count ?? 1);
    });
  } catch (err) {
    console.warn(`[rate-limit] ${key.split(":")[0]}: allowing because the limiter failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: true, remaining: limit };
  }
  if (count > limit) {
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((windowStart.getTime() + windowMs - nowMs) / 1000)) };
  }
  return { ok: true, remaining: limit - count };
}

/** Delete buckets whose window started more than a day before `now` (also runs automatically). */
export async function pruneRateLimitBuckets(now: Date = new Date()): Promise<number> {
  const deleted = await withSystem((tx) =>
    tx
      .delete(rateLimitBuckets)
      .where(lt(rateLimitBuckets.windowStart, new Date(now.getTime() - DAY_MS)))
      .returning({ key: rateLimitBuckets.key }),
  );
  return deleted.length;
}
