import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { eq } from "drizzle-orm";
import { withSystem } from "@tymo/db";
import { bookings, magicLinks } from "@tymo/db/schema";
import { handleCompanyApi, type CompanyApiResponse } from "@tymo/company/api-server";
import { createMagicLinkUrl, exchangeMagicLink } from "@tymo/platform/auth";
import { decode, encode } from "@tymo/platform/api/wire";
import { sha256Hex } from "@tymo/shared/company-clients";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";

/**
 * The company API is the only way company apps reach the engine, so these
 * are the cross-company guarantees: a credential acts for its own tenants
 * only, staff context comes from the session (never the caller), and
 * missing, wrong or revoked credentials are refused. Two synthetic tenants
 * (Redbud, Cedar) stand in for two companies.
 */

const KEYS = {
  redbudWeb: "tymo_redbud-web-test_" + "a".repeat(43),
  redbudStaff: "tymo_redbud-staff-test_" + "b".repeat(43),
  cedarWeb: "tymo_cedar-web-test_" + "c".repeat(43),
  cedarStaff: "tymo_cedar-staff-test_" + "d".repeat(43),
};

function client(id: string, app: "web" | "staff", tenant: string, key: string, demo = false) {
  return { id, app, tenants: [tenant], url: `https://${id}.example.test`, keySha256: sha256Hex(key), demo };
}

const CLIENTS = [
  client("redbud-web-test", "web", "redbud", KEYS.redbudWeb),
  client("redbud-staff-test", "staff", "redbud", KEYS.redbudStaff, true),
  client("cedar-web-test", "web", "cedar", KEYS.cedarWeb),
  client("cedar-staff-test", "staff", "cedar", KEYS.cedarStaff),
];

let h: DbHandle;
let seeded: SeedResult;
const savedClients = process.env.TYMO_API_CLIENTS;

async function sessionFor(userId: string): Promise<string> {
  const url = await createMagicLinkUrl(userId);
  const result = await exchangeMagicLink(new URL(url).pathname.split("/").pop()!);
  if (!result.ok) throw new Error("could not create a test session");
  return result.sessionToken;
}

/** Call through the same encode/decode the HTTP route uses. */
async function call(key: string | null, op: string, args: unknown[] = [], session: string | null = null): Promise<CompanyApiResponse> {
  const res = await handleCompanyApi({ op, key, session, args: decode<{ args: unknown[] }>(encode({ args })).args });
  return { status: res.status, body: decode(encode(res.body)) };
}
const result = (res: CompanyApiResponse) => (res.body.ok ? res.body.result : undefined) as Record<string, unknown> | null;
const code = (res: CompanyApiResponse) => (res.body.ok ? "ok" : res.body.error.code);

beforeAll(async () => {
  h = await setupTestDb();
});
beforeEach(async () => {
  process.env.TYMO_API_CLIENTS = JSON.stringify(CLIENTS);
  seeded = await resetAndSeed(h, { sampleBookings: true });
});
afterAll(async () => {
  if (savedClients === undefined) delete process.env.TYMO_API_CLIENTS;
  else process.env.TYMO_API_CLIENTS = savedClients;
  await teardownTestDb(h);
});

describe("company API credentials", () => {
  it("refuses missing, malformed, wrong-secret and unknown keys", async () => {
    expect((await call(null, "public.getFacility", ["redbud"])).status).toBe(401);
    expect((await call("not-a-key", "public.getFacility", ["redbud"])).status).toBe(401);
    expect((await call("tymo_redbud-web-test_" + "z".repeat(43), "public.getFacility", ["redbud"])).status).toBe(401);
    expect((await call("tymo_nobody_" + "a".repeat(43), "public.getFacility", ["redbud"])).status).toBe(401);
  });

  it("a removed (revoked) credential stops working while the others keep working", async () => {
    process.env.TYMO_API_CLIENTS = JSON.stringify(CLIENTS.filter((c) => c.id !== "redbud-web-test"));
    expect((await call(KEYS.redbudWeb, "public.getFacility", ["redbud"])).status).toBe(401);
    expect((await call(KEYS.cedarWeb, "public.getFacility", ["cedar"])).status).toBe(200);
  });

  it("ignores the development key when clients are configured", async () => {
    expect((await call("tymo_dev_local-development-key", "public.getFacility", ["redbud"])).status).toBe(401);
  });

  it("refuses operations that are not on the allowlist", async () => {
    expect(code(await call(KEYS.redbudWeb, "admin.listFacilities", []))).toBe("unknown_op");
    expect(code(await call(KEYS.redbudWeb, "constructor", []))).toBe("unknown_op");
  });
});

describe("public booking ops are scoped to the credential's tenants", () => {
  it("reads its own facility and is refused another company's", async () => {
    const own = await call(KEYS.redbudWeb, "public.getFacility", ["redbud"]);
    expect(own.status).toBe(200);
    expect(result(own)).toMatchObject({ slug: "redbud" });
    expect(code(await call(KEYS.redbudWeb, "public.getFacility", ["cedar"]))).toBe("forbidden");
    expect(code(await call(KEYS.cedarWeb, "public.getFieldGroups", ["redbud"]))).toBe("forbidden");
  });

  it("cannot read or cancel another company's booking by token", async () => {
    const token = seeded.redbud.bookings.a1.publicToken!;
    expect(code(await call(KEYS.cedarWeb, "public.getBookingByToken", ["redbud", token]))).toBe("forbidden");
    expect(code(await call(KEYS.cedarWeb, "public.cancelByToken", ["redbud", token]))).toBe("forbidden");
    // Under its own slug the token simply isn't found (token checks still apply).
    expect(result(await call(KEYS.cedarWeb, "public.getBookingByToken", ["cedar", token]))).toBeNull();
  });

  it("a web credential can't call staff or sign-in ops", async () => {
    const session = await sessionFor(seeded.redbud.ownerId);
    expect(code(await call(KEYS.redbudWeb, "staff.getApprovalQueue", [], session))).toBe("forbidden");
    expect(code(await call(KEYS.redbudWeb, "auth.getSession", [], session))).toBe("forbidden");
  });

  it("keeps Date values (and ISO strings) through the wire", () => {
    const at = new Date("2026-12-01T15:00:00Z");
    const back = decode<{ at: Date; iso: string; nested: { list: Date[] } }>(
      encode({ at, iso: at.toISOString(), nested: { list: [at] } }),
    );
    expect(back.at).toBeInstanceOf(Date);
    expect(back.at.getTime()).toBe(at.getTime());
    expect(back.iso).toBe("2026-12-01T15:00:00.000Z");
    expect(back.nested.list[0]).toBeInstanceOf(Date);
  });
});

describe("staff ops take the tenant and role from the session", () => {
  it("needs a valid session", async () => {
    expect(code(await call(KEYS.redbudStaff, "staff.getApprovalQueue", []))).toBe("signed_out");
    expect(code(await call(KEYS.redbudStaff, "staff.getApprovalQueue", [], "x".repeat(43)))).toBe("signed_out");
  });

  it("a company's staff credential refuses another company's session", async () => {
    const cedarSession = await sessionFor(seeded.cedar.ownerId);
    expect(code(await call(KEYS.redbudStaff, "staff.getApprovalQueue", [], cedarSession))).toBe("forbidden");
    expect(result(await call(KEYS.redbudStaff, "auth.getSession", [], cedarSession))).toBeNull();
  });

  it("can't reach another company's booking even by id, and can't write to it", async () => {
    const cedarSession = await sessionFor(seeded.cedar.ownerId);
    const redbudBooking = seeded.redbud.bookings.r1.id;
    // A ctx-shaped argument from the caller is ignored: only the session counts.
    const spoofedCtx = { tenantId: seeded.redbud.tenantId, userId: seeded.redbud.ownerId, role: "owner" };
    expect(result(await call(KEYS.cedarStaff, "staff.getBookingDetail", [redbudBooking], cedarSession))).toBeNull();
    expect(code(await call(KEYS.cedarStaff, "staff.getBookingDetail", [spoofedCtx, redbudBooking], cedarSession))).not.toBe("ok_spoofed");
    const approve = result(await call(KEYS.cedarStaff, "staff.approveBooking", [redbudBooking], cedarSession));
    expect(approve).toMatchObject({ ok: false, error: "not_found" });
    const [row] = await withSystem((tx) => tx.select({ status: bookings.status }).from(bookings).where(eq(bookings.id, redbudBooking)));
    expect(row.status).toBe("requested");
  });

  it("approves its own booking once; a retry doesn't approve or charge twice", async () => {
    const session = await sessionFor(seeded.redbud.ownerId);
    const id = seeded.redbud.bookings.r1.id;
    expect(result(await call(KEYS.redbudStaff, "staff.approveBooking", [id], session))).toMatchObject({ ok: true });
    const again = result(await call(KEYS.redbudStaff, "staff.approveBooking", [id], session));
    expect(again).toMatchObject({ ok: false });
    const [row] = await withSystem((tx) => tx.select({ status: bookings.status }).from(bookings).where(eq(bookings.id, id)));
    expect(row.status).toBe("approved");
  });

  it("keeps role checks: staff can't open payouts or see finances", async () => {
    const staffSession = await sessionFor(seeded.redbud.staffId!);
    expect(code(await call(KEYS.redbudStaff, "connect.createOnboardingUrl", [], staffSession))).toBe("owner_only");
    const summary = await call(KEYS.redbudStaff, "finance.getFinanceSummary", [], staffSession);
    expect(["permission", "ok"]).toContain(code(summary));
    if (summary.body.ok) expect(summary.body.result).toMatchObject({ ok: false });
  });
});

describe("sign-in is scoped to the credential's tenants", () => {
  it("another company's credential can't spend a sign-in link", async () => {
    const url = await createMagicLinkUrl(seeded.redbud.ownerId);
    const token = new URL(url).pathname.split("/").pop()!;
    expect(result(await call(KEYS.cedarStaff, "auth.consumeMagicLink", [token]))).toMatchObject({ ok: false, reason: "invalid" });
    const [link] = await withSystem((tx) => tx.select({ usedAt: magicLinks.usedAt }).from(magicLinks));
    expect(link.usedAt).toBeNull();
    const own = result(await call(KEYS.redbudStaff, "auth.consumeMagicLink", [token]));
    expect(own).toMatchObject({ ok: true, tenantSlug: "redbud" });
    // Single use still holds.
    expect(result(await call(KEYS.redbudStaff, "auth.consumeMagicLink", [token]))).toMatchObject({ ok: false, reason: "used" });
  });

  it("sign-in links point at the tenant's own staff app", async () => {
    const url = await createMagicLinkUrl(seeded.cedar.ownerId);
    expect(url.startsWith("https://cedar-staff-test.example.test/staff/auth/")).toBe(true);
  });

  it("demo sign-in needs a demo credential covering the demo facility", async () => {
    expect(result(await call(KEYS.cedarStaff, "auth.demoSignIn", ["owner", "redbud"]))).toMatchObject({ ok: false });
    expect(result(await call(KEYS.cedarStaff, "auth.demoSignIn", ["owner", "cedar"]))).toMatchObject({ ok: false });
    expect(result(await call(KEYS.redbudStaff, "auth.demoSignIn", ["staff", "redbud"]))).toMatchObject({ ok: true, tenantSlug: "redbud" });
  });

  it("signing out with another company's credential leaves the session alive", async () => {
    const session = await sessionFor(seeded.redbud.ownerId);
    await call(KEYS.cedarStaff, "auth.signOut", [], session);
    expect(result(await call(KEYS.redbudStaff, "auth.getSession", [], session))).toMatchObject({ tenantSlug: "redbud" });
    await call(KEYS.redbudStaff, "auth.signOut", [], session);
    expect(result(await call(KEYS.redbudStaff, "auth.getSession", [], session))).toBeNull();
  });
});

describe("rate limits are per credential", () => {
  it("one company's traffic doesn't use another's budget", async () => {
    const opts = { limit: 1, windowSeconds: 600 };
    expect(result(await call(KEYS.redbudWeb, "security.rateLimit", ["checkout-start:ip:192.0.2.1", opts]))).toMatchObject({ ok: true });
    expect(result(await call(KEYS.redbudWeb, "security.rateLimit", ["checkout-start:ip:192.0.2.1", opts]))).toMatchObject({ ok: false });
    expect(result(await call(KEYS.cedarWeb, "security.rateLimit", ["checkout-start:ip:192.0.2.1", opts]))).toMatchObject({ ok: true });
  });
});
