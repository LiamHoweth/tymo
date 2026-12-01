import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { env } from "@tymo/shared/env";
import type { StaffRole } from "@tymo/shared/types";
import { callTymo } from "../api/client";
import type { ApiOp } from "../api/ops";
import { TymoApiError } from "../api/wire";
import type { MagicLinkResult, StaffSession } from "./index";
import { SESSION_COOKIE, looksLikeToken, sessionCookieOptions } from "./tokens";

/**
 * Staff sign-in for company staff apps, over the company API. Same names and
 * behavior as @tymo/platform/auth, but the session lives in Tymo services:
 * this app only keeps the raw session token in its httpOnly cookie and
 * sends it with each staff call.
 */
export type { StaffSession };

async function sessionToken(): Promise<string | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token && looksLikeToken(token) ? token : null;
}

/** The signed-in staff member, or null. Cached per request. */
export const getStaffSession = cache(async (): Promise<StaffSession | null> => {
  const token = await sessionToken();
  if (!token) return null;
  return callTymo<StaffSession | null>("auth.getSession", [], { session: token });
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

/**
 * Call a staff operation as the signed-in staff member. Tymo services
 * derives the facility and role from the session; a lapsed session sends
 * the browser to sign in again.
 */
export async function staffCall<T = unknown>(op: ApiOp, args: unknown[]): Promise<T> {
  const token = await sessionToken();
  if (!token) redirect("/staff/login");
  try {
    return await callTymo<T>(op, args, { session: token });
  } catch (err) {
    if (err instanceof TymoApiError && err.code === "signed_out") redirect("/staff/login");
    if (err instanceof TymoApiError && err.code === "owner_only") redirect("/staff?notice=owner-only");
    throw err;
  }
}

/** Always resolves the same way whether or not the email exists (no account enumeration). */
export async function requestMagicLink(email: string): Promise<void> {
  try {
    await callTymo("auth.requestMagicLink", [email]);
  } catch (err) {
    console.error("[auth] could not request a sign-in link", err);
  }
}

async function keepSession(result: MagicLinkResult): Promise<{ ok: true } | { ok: false; reason: "invalid" | "expired" | "used" }> {
  if (!result.ok) return result;
  (await cookies()).set(SESSION_COOKIE, result.sessionToken, sessionCookieOptions(env.isProd, new Date(result.expiresAt)));
  return { ok: true };
}

/** Verifies the emailed token with Tymo services and sets the session cookie. */
export async function consumeMagicLink(token: string) {
  if (!looksLikeToken(token)) return { ok: false as const, reason: "invalid" as const };
  return keepSession(await callTymo<MagicLinkResult>("auth.consumeMagicLink", [token]));
}

/** One-tap sign-in for a seeded demo account (demo credentials only). */
export async function demoSignIn(role: StaffRole, tenantSlug = "redbud") {
  return keepSession(await callTymo<MagicLinkResult>("auth.demoSignIn", [role, tenantSlug]));
}

export async function signOut(): Promise<void> {
  const store = await cookies();
  const token = await sessionToken();
  if (token) {
    try {
      await callTymo("auth.signOut", [], { session: token });
    } catch (err) {
      console.error("[auth] could not end the session", err);
    }
  }
  store.delete(SESSION_COOKIE);
}
