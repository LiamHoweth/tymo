import { redirect, unstable_rethrow } from "next/navigation";
import { requireOwner } from "@tymo/platform/auth/remote";
import { refreshConnectStatus } from "@tymo/company/remote/finance";

/** Stripe onboarding return_url: pull the account status into the facility's flags, then back to Settings. */
export async function GET(): Promise<Response> {
  const session = await requireOwner();
  let ok = true;
  try {
    await refreshConnectStatus(session.tenantId);
  } catch (err) {
    unstable_rethrow(err);
    ok = false;
    console.error("[stripe] could not refresh account status", err);
  }
  redirect(ok ? "/staff/settings?payouts=updated" : "/staff/settings?payouts=error");
}
