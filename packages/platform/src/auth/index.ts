import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { and, eq, gt, isNull } from "drizzle-orm";
import type { StaffContext, StaffRole } from "@tymo/shared/types";
import { env } from "@tymo/shared/env";
import { companyUrls } from "@tymo/shared/company-clients";
import { withSystem, type Tx } from "@tymo/db";
import { magicLinks, staffSessions, tenants, users } from "@tymo/db/schema";
import { notify } from "@tymo/platform/email/notify";
import {
  SESSION_COOKIE,
  checkMagicLink,
  generateToken,
  hashToken,
  looksLikeToken,
  magicLinkExpiry,
  normalizeEmail,
  sessionCookieOptions,
  sessionExpiry,
} from "./tokens";

/**
 * Staff authentication: emailed magic links (15 minutes, single use) and
 * a session token (30 days). Owned by the auth module and run by Tymo
 * services; company staff apps reach it through the company API
 * (@tymo/platform/auth/remote) and keep the session token in their own
 * httpOnly cookie. Only sha256 hashes of link and session tokens are stored.
 */
export interface StaffSession extends StaffContext {
  email: string;
  name: string;
  role: StaffRole;
  tenantSlug: string;
  tenantName: string;
}

/** The staff member a raw session token belongs to, or null (expired, unknown or malformed). */
export async function sessionFromToken(token: string | null | undefined): Promise<StaffSession | null> {
  if (!token || !looksLikeToken(token)) return null;
  const [row] = await withSystem((tx) =>
    tx
      .select({
        tenantId: staffSessions.tenantId,
        userId: users.id,
        role: users.role,
        email: users.email,
        name: users.name,
        tenantSlug: tenants.slug,
        tenantName: tenants.name,
      })
      .from(staffSessions)
      .innerJoin(users, and(eq(users.id, staffSessions.userId), eq(users.tenantId, staffSessions.tenantId)))
      .innerJoin(tenants, eq(tenants.id, staffSessions.tenantId))
      .where(and(eq(staffSessions.tokenHash, hashToken(token)), gt(staffSessions.expiresAt, new Date())))
      .limit(1),
  );
  return row ?? null;
}

/** The signed-in staff member, or null. Cached per request. */
export const getStaffSession = cache(async (): Promise<StaffSession | null> => {
  return sessionFromToken((await cookies()).get(SESSION_COOKIE)?.value);
});

/** Redirects to /staff/login when signed out. */
export async function requireStaff(): Promise<StaffSession> {
  const session = await getStaffSession();
  if (!session) redirect("/staff/login");
  return session;
}

/** Like requireStaff, but redirects staff (non-owners) to /staff with a notice. */
export async function requireOwner(): Promise<StaffSession> {
  const session = await requireStaff();
  if (session.role !== "owner") redirect("/staff?notice=owner-only");
  return session;
}

const covers = (allowed: string[] | undefined, slug: string) =>
  !allowed || allowed.includes("*") || allowed.includes(slug);

/**
 * Always resolves the same way whether or not the email exists (no account
 * enumeration). `tenantSlugs` limits which facilities may send a link (the
 * calling company credential's tenants); omit it for every facility.
 */
export async function requestMagicLink(email: string, opts: { tenantSlugs?: string[] } = {}): Promise<void> {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  let members: { id: string; tenantId: string; tenantSlug: string }[] = [];
  try {
    members = await withSystem((tx) =>
      tx
        .select({ id: users.id, tenantId: users.tenantId, tenantSlug: tenants.slug })
        .from(users)
        .innerJoin(tenants, eq(tenants.id, users.tenantId))
        .where(eq(users.email, normalized)),
    );
  } catch (err) {
    console.error("[auth] magic link lookup failed", err);
    return;
  }
  // One link per membership; v1 normally has exactly one.
  for (const member of members.filter((m) => covers(opts.tenantSlugs, m.tenantSlug))) {
    try {
      const url = await withSystem((tx) => insertMagicLink(tx, member.id, member.tenantId));
      await notify(member.tenantId, { kind: "staff_sign_in", userId: member.id, url });
    } catch (err) {
      console.error("[auth] could not send a magic link", err);
    }
  }
}

export type MagicLinkResult =
  | { ok: true; sessionToken: string; expiresAt: Date; tenantSlug: string }
  | { ok: false; reason: "invalid" | "expired" | "used" };

/**
 * Verify a one-time sign-in token and create a session row. Returns the raw
 * session token for the caller to keep in its own cookie. With
 * `tenantSlugs`, a link for any other facility counts as invalid and is not
 * spent.
 */
export async function exchangeMagicLink(token: string, opts: { tenantSlugs?: string[] } = {}): Promise<MagicLinkResult> {
  if (!looksLikeToken(token)) return { ok: false, reason: "invalid" };
  const now = new Date();
  return withSystem(async (tx): Promise<MagicLinkResult> => {
    const [found] = await tx
      .select({ link: magicLinks, tenantSlug: tenants.slug })
      .from(magicLinks)
      .innerJoin(tenants, eq(tenants.id, magicLinks.tenantId))
      .where(eq(magicLinks.tokenHash, hashToken(token)))
      .limit(1);
    if (!found || !covers(opts.tenantSlugs, found.tenantSlug)) return { ok: false, reason: "invalid" };
    const { link } = found;
    const check = checkMagicLink(link, now);
    if (check !== "ok") return { ok: false, reason: check };
    // Single use: only the request that flips used_at gets a session.
    const claimed = await tx
      .update(magicLinks)
      .set({ usedAt: now })
      .where(and(eq(magicLinks.id, link.id), isNull(magicLinks.usedAt)))
      .returning({ id: magicLinks.id });
    if (claimed.length === 0) return { ok: false, reason: "used" };
    const sessionToken = generateToken();
    const expiresAt = sessionExpiry(now);
    await tx.insert(staffSessions).values({
      userId: link.userId,
      tenantId: link.tenantId,
      tokenHash: hashToken(sessionToken),
      expiresAt,
    });
    return { ok: true, sessionToken, expiresAt, tenantSlug: found.tenantSlug };
  });
}

/** Delete one session row by its raw token (sign out). Never throws. */
export async function endSession(token: string | null | undefined): Promise<void> {
  if (!token || !looksLikeToken(token)) return;
  try {
    await withSystem((tx) => tx.delete(staffSessions).where(eq(staffSessions.tokenHash, hashToken(token))));
  } catch (err) {
    console.error("[auth] could not delete the session row", err);
  }
}

/** Verifies the token, creates a session and sets the cookie. */
export async function consumeMagicLink(
  token: string,
): Promise<{ ok: true } | { ok: false; reason: "invalid" | "expired" | "used" }> {
  const result = await exchangeMagicLink(token);
  if (!result.ok) return result;
  (await cookies()).set(SESSION_COOKIE, result.sessionToken, sessionCookieOptions(env.isProd, result.expiresAt));
  return { ok: true };
}

export async function signOut(): Promise<void> {
  const store = await cookies();
  await endSession(store.get(SESSION_COOKIE)?.value);
  store.delete(SESSION_COOKIE);
}

/** Mint a sign-in URL for a user (used by invites and the dev seed). */
export async function createMagicLinkUrl(userId: string): Promise<string> {
  return withSystem(async (tx) => {
    const [user] = await tx.select({ id: users.id, tenantId: users.tenantId }).from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new Error(`user ${userId} not found`);
    return insertMagicLink(tx, user.id, user.tenantId);
  });
}

/** The seeded demo account for a role at a demo facility, or null. Demo deployments only. */
export async function demoUserId(role: StaffRole, tenantSlug = "redbud"): Promise<string | null> {
  const email = `${role === "staff" ? "staff" : "owner"}@${tenantSlug}.example`;
  const [row] = await withSystem((tx) =>
    tx
      .select({ id: users.id })
      .from(users)
      .innerJoin(tenants, eq(tenants.id, users.tenantId))
      .where(and(eq(users.email, email), eq(tenants.slug, tenantSlug)))
      .limit(1),
  );
  return row?.id ?? null;
}

async function insertMagicLink(tx: Tx, userId: string, tenantId: string): Promise<string> {
  const token = generateToken();
  await tx.insert(magicLinks).values({ userId, tenantId, tokenHash: hashToken(token), expiresAt: magicLinkExpiry() });
  const [tenant] = await tx.select({ slug: tenants.slug }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  return `${companyUrls(tenant?.slug).staff}/staff/auth/${token}`;
}
