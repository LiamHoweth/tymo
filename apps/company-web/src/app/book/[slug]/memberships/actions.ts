"use server";

import { redirect } from "next/navigation";
import type { StartMembershipResult } from "@tymo/shared/payments";
import { getClientKey } from "@/app/_lib/client-key";
import { createMembershipPortalUrl, startMembershipCheckout } from "@/app/_lib/memberships";
import { requireBookingAccess } from "@/app/_lib/public-preview";
import { LIMITS, withinLimit } from "@/app/_lib/throttle";
import { phoneDigits } from "@/components/booking/validate";
import type { JoinState, PortalState } from "@/components/memberships/action-types";
import { isSafeRedirect, validateJoin, type JoinErrors, type JoinValues } from "@/components/memberships/copy";

const str = (data: FormData, key: string) => {
  const value = data.get(key);
  return typeof value === "string" ? value : "";
};

const START_FAILED_COPY = "Couldn't open checkout. Check your signal and try again. You haven't been charged.";
const PORTAL_FAILED_COPY = "Couldn't open billing just now. Nothing changed. Try again in a moment.";

/**
 * Join form -> hosted checkout. The engine validates again, creates a
 * pending membership and the provider's checkout, and rate limits by
 * client key. Nothing is charged here; payment happens on the checkout page.
 */
export async function startMembership(slug: string, planId: string, prev: JoinState, data: FormData): Promise<JoinState> {
  requireBookingAccess();
  const attempt = prev.attempt + 1;
  const values: JoinValues = {
    name: str(data, "name").trim(),
    email: str(data, "email").trim(),
    phone: str(data, "phone").trim(),
    acceptTerms: data.get("acceptTerms") === "on",
  };

  const fieldErrors = validateJoin(values);
  if (Object.keys(fieldErrors).length) return { fieldErrors, error: null, planUnavailable: false, attempt };

  let result: StartMembershipResult;
  try {
    result = await startMembershipCheckout(
      slug,
      { planId, name: values.name, email: values.email, phone: phoneDigits(values.phone), acceptTerms: values.acceptTerms },
      { clientKey: await getClientKey() },
    );
  } catch (error) {
    console.error("[memberships] startMembershipCheckout failed", error);
    return { fieldErrors: {}, error: START_FAILED_COPY, planUnavailable: false, attempt };
  }

  if (!result.ok) {
    const { planId: planError, ...rest } = result.fieldErrors ?? {};
    const inline: JoinErrors = rest;
    const hasInline = Object.keys(inline).length > 0;
    return {
      fieldErrors: inline,
      error: hasInline && !planError ? null : (planError ?? result.message),
      planUnavailable: result.error === "not_found" || result.error === "not_available" || !!planError,
      attempt,
    };
  }

  if (!isSafeRedirect(result.url)) {
    console.error("[memberships] checkout URL rejected");
    return { fieldErrors: {}, error: START_FAILED_COPY, planUnavailable: false, attempt };
  }
  redirect(result.url);
}

/** Member page -> "Manage billing" / "Update card": the provider's hosted billing portal. */
export async function openBillingPortal(slug: string, token: string, prev: PortalState): Promise<PortalState> {
  requireBookingAccess();
  const attempt = prev.attempt + 1;
  if (!(await withinLimit(LIMITS.membershipPortal))) {
    return { error: "Too many tries from this connection. Wait a few minutes, then try again.", attempt };
  }

  let result: Awaited<ReturnType<typeof createMembershipPortalUrl>>;
  try {
    result = await createMembershipPortalUrl(slug, token);
  } catch (error) {
    console.error("[memberships] createMembershipPortalUrl failed", error);
    return { error: PORTAL_FAILED_COPY, attempt };
  }
  if (!result.ok) return { error: result.message || PORTAL_FAILED_COPY, attempt };
  if (!isSafeRedirect(result.url)) {
    console.error("[memberships] portal URL rejected");
    return { error: PORTAL_FAILED_COPY, attempt };
  }
  redirect(result.url);
}
