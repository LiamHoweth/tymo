import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createTestDbHandle, truncateAll, type Db, type DbHandle } from "@tymo/db/client";
import { setDbForTests } from "@tymo/db";
import { rateLimitBuckets } from "@tymo/db/schema";
import { pruneRateLimitBuckets, rateLimit } from "./rate-limit";

// 12:00:20 UTC: 40 seconds left in the current minute window.
const NOW = new Date("2026-12-01T12:00:20Z");

let h: DbHandle;

beforeAll(async () => {
  h = await createTestDbHandle();
  setDbForTests(h.db);
});
beforeEach(async () => {
  await truncateAll(h);
  vi.setSystemTime(NOW);
});
afterEach(() => {
  setDbForTests(h.db);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  setDbForTests(null);
  await h.close();
});

describe("rateLimit", () => {
  it("allows up to the limit per fixed window, then says when to retry", async () => {
    const opts = { limit: 2, windowSeconds: 60 };
    expect(await rateLimit("checkout:ip:203.0.113.9", opts)).toEqual({ ok: true, remaining: 1 });
    expect(await rateLimit("checkout:ip:203.0.113.9", opts)).toEqual({ ok: true, remaining: 0 });
    expect(await rateLimit("checkout:ip:203.0.113.9", opts)).toEqual({ ok: false, retryAfterSeconds: 40 });
    // Another subject has its own budget.
    expect(await rateLimit("checkout:ip:198.51.100.7", opts)).toEqual({ ok: true, remaining: 1 });
    // The next window starts fresh.
    vi.setSystemTime(new Date("2026-12-01T12:01:00Z"));
    expect(await rateLimit("checkout:ip:203.0.113.9", opts)).toEqual({ ok: true, remaining: 1 });
    const rows = await h.db.select().from(rateLimitBuckets);
    expect(rows.map((r) => [r.key, r.windowStart.toISOString(), r.count]).sort()).toEqual(
      [
        ["checkout:ip:198.51.100.7", "2026-12-01T12:00:00.000Z", 1],
        ["checkout:ip:203.0.113.9", "2026-12-01T12:00:00.000Z", 3],
        ["checkout:ip:203.0.113.9", "2026-12-01T12:01:00.000Z", 1],
      ].sort(),
    );
  });

  it("aligns windows to the window length", async () => {
    vi.setSystemTime(new Date("2026-12-01T12:07:30Z"));
    expect(await rateLimit("sync:tenant:a", { limit: 1, windowSeconds: 600 })).toEqual({ ok: true, remaining: 0 });
    expect(await rateLimit("sync:tenant:a", { limit: 1, windowSeconds: 600 })).toEqual({ ok: false, retryAfterSeconds: 150 });
    const [row] = await h.db.select().from(rateLimitBuckets);
    expect(row.windowStart.toISOString()).toBe("2026-12-01T12:00:00.000Z");
  });

  it("prunes buckets older than a day", async () => {
    await h.db.insert(rateLimitBuckets).values([
      { key: "old", windowStart: new Date("2026-11-29T12:00:00Z"), count: 4 },
      { key: "recent", windowStart: new Date("2026-12-01T11:00:00Z"), count: 1 },
    ]);
    expect(await pruneRateLimitBuckets(NOW)).toBe(1);
    expect((await h.db.select().from(rateLimitBuckets)).map((r) => r.key)).toEqual(["recent"]);
  });

  it("fails open when the database is down", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken = {
      transaction: async () => {
        throw new Error("connection refused");
      },
    } as unknown as Db;
    setDbForTests(broken);
    expect(await rateLimit("refund:user:1", { limit: 3, windowSeconds: 60 })).toEqual({ ok: true, remaining: 3 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/rate-limit.*allowing/));
  });
});
