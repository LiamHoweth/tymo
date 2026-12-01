import "server-only";
import { unstable_rethrow } from "next/navigation";
import { cache } from "react";
import type { StaffSession } from "@tymo/platform/auth/remote";
import { normalizeCurrency } from "@tymo/shared/money";
import { getConnectStatus } from "@tymo/company/remote/finance";
import { listPlans } from "@tymo/company/remote/memberships";

/**
 * The facility's charging currency, for parsing typed prices. Read from the
 * Connect status (any staff may read it), then from an existing plan, then
 * the schema default. Cached per request.
 */
export const facilityCurrency = cache(async (session: StaffSession): Promise<string> => {
  try {
    const status = await getConnectStatus(session);
    if (status.currency) return normalizeCurrency(status.currency);
  } catch (err) {
    unstable_rethrow(err);
    // Fall through to the plans.
  }
  try {
    const [plan] = await listPlans(session);
    if (plan?.currency) return normalizeCurrency(plan.currency);
  } catch (err) {
    unstable_rethrow(err);
    // Fall through to the default.
  }
  return "usd";
});
