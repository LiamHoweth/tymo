"use server";

import { RedirectType, redirect } from "next/navigation";
import { completeFakeCheckout } from "@/app/_lib/memberships";
import { requireBookingAccess } from "@/app/_lib/public-preview";
import { LIMITS, withinLimit } from "@/app/_lib/throttle";
import { cardDigits } from "@/components/booking/validate";
import type { FakePayState } from "@/components/memberships/action-types";
import { isSafeRedirect } from "@/components/memberships/copy";

const SERVICE_DOWN_COPY = "Couldn't reach the payment service. You haven't been charged. Try again.";

/** Demo checkout -> pay with a test card. Fake payments only; the engine refuses otherwise. */
export async function payFakeCheckout(sessionId: string, prev: FakePayState, data: FormData): Promise<FakePayState> {
  requireBookingAccess();
  const attempt = prev.attempt + 1;
  const raw = data.get("cardNumber");
  const digits = cardDigits(typeof raw === "string" ? raw : "");
  if (digits.length !== 16) {
    return { error: null, fieldError: "Enter the 16-digit card number.", needsAction: false, attempt };
  }
  if (!(await withinLimit(LIMITS.fakeCheckout))) {
    return {
      error: "Too many tries from this connection. Wait a few minutes, then try again.",
      fieldError: null,
      needsAction: false,
      attempt,
    };
  }

  let result: Awaited<ReturnType<typeof completeFakeCheckout>>;
  try {
    result = await completeFakeCheckout(sessionId, { cardNumber: digits, authenticated: data.get("authenticated") === "1" });
  } catch (error) {
    console.error("[pay/fake] completeFakeCheckout failed", error);
    return { error: SERVICE_DOWN_COPY, fieldError: null, needsAction: false, attempt };
  }

  if (!result.ok) {
    return {
      error: result.needsAction ? null : result.message || "Your card was declined. Try another card. You haven't been charged.",
      fieldError: null,
      needsAction: !!result.needsAction,
      attempt,
    };
  }
  if (!isSafeRedirect(result.redirectUrl)) {
    console.error("[pay/fake] redirect URL rejected");
    return {
      error: "The demo payment went through, but we couldn't open your member page. Ask the front desk for your member link.",
      fieldError: null,
      needsAction: false,
      attempt,
    };
  }
  // Replace: Back from the member page shouldn't land on a paid checkout.
  redirect(result.redirectUrl, RedirectType.replace);
}
