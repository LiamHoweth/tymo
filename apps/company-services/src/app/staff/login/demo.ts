"use server";

import { redirect } from "next/navigation";
import { env } from "@tymo/shared/env";
import { demoSignIn as signInAsDemo } from "@tymo/platform/auth/remote";

/**
 * One-tap sign-in for the seeded demo accounts (fictional facility). Only
 * reachable when TYMO_DEMO=1. Tymo services mints and consumes a normal
 * one-time sign-in link for the account, so the demo uses the same token
 * and session path as email sign-in; this action keeps the session cookie,
 * then lands on the staff app.
 */
export async function demoSignIn(formData: FormData): Promise<void> {
  if (!env.demoMode) redirect("/staff/login");
  const role = formData.get("role") === "staff" ? "staff" : "owner";

  const result = await signInAsDemo(role);
  if (!result.ok) redirect(`/staff/login?error=${result.reason}`);
  redirect("/staff");
}
