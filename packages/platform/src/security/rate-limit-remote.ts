import "server-only";
import { callTymo } from "../api/client";
import type { RateLimitResult } from "./rate-limit";

/**
 * rateLimit() for company apps: the buckets live in Tymo services, keyed per
 * company credential. Fails open, like the local limiter: a broken limiter
 * must never take checkout or refunds down with it.
 */
export async function rateLimit(key: string, opts: { limit: number; windowSeconds: number }): Promise<RateLimitResult> {
  try {
    return await callTymo<RateLimitResult>("security.rateLimit", [key, opts]);
  } catch (err) {
    console.warn(`[rate-limit] ${key.split(":")[0]}: allowing because the limiter failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: true, remaining: opts.limit };
  }
}
