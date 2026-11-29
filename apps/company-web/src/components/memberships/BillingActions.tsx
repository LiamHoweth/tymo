"use client";

import { useActionState, useState } from "react";
import { Notice, buttonClass } from "@tymo/ui";
import type { PortalState } from "./action-types";

/**
 * "Update card" (when a renewal failed) and "Manage billing". Both open
 * the provider's hosted billing portal through a server action; card
 * details never touch this page.
 */
export function BillingActions({
  action,
  needsPaymentUpdate,
  canManageBilling,
  facilityName,
  helpLine,
}: {
  action: (prev: PortalState, data: FormData) => Promise<PortalState>;
  needsPaymentUpdate: boolean;
  canManageBilling: boolean;
  facilityName: string;
  helpLine: string;
}) {
  const [state, formAction, pending] = useActionState(action, { error: null, attempt: 0 });
  const [clicked, setClicked] = useState<"update" | "manage" | null>(null);

  const label = (which: "update" | "manage", idle: string) => (pending && clicked === which ? "Opening..." : idle);

  return (
    <form
      action={formAction}
      onSubmit={(e) => {
        if (pending) e.preventDefault();
      }}
      className="space-y-4"
    >
      {state.error ? (
        <Notice tone="danger" live="assertive">
          {state.error}
        </Notice>
      ) : null}

      {needsPaymentUpdate ? (
        <Notice
          tone="danger"
          title="Your last payment didn't go through"
          actions={
            canManageBilling ? (
              <button
                type="submit"
                onClick={() => setClicked("update")}
                aria-disabled={pending || undefined}
                className={buttonClass({ variant: "accent", size: "md" })}
              >
                {label("update", "Update card")}
              </button>
            ) : null
          }
        >
          {canManageBilling
            ? `Update your card to keep your ${facilityName} membership active.`
            : `To keep your membership active, ${helpLine}.`}
        </Notice>
      ) : null}

      {canManageBilling ? (
        <section aria-labelledby="billing-title" className="rounded-[22px] border border-line bg-white p-4 sm:p-5">
          <h2 id="billing-title" className="text-[13px] font-bold uppercase tracking-[0.12em] text-text">
            Billing
          </h2>
          <p className="mt-2 text-[15px] leading-relaxed text-muted">
            Change your card, see receipts, or cancel your membership on a secure billing page.
          </p>
          <button
            type="submit"
            onClick={() => setClicked("manage")}
            aria-disabled={pending || undefined}
            className={buttonClass({ variant: needsPaymentUpdate ? "ghost" : "ink", size: "md" }, "mt-4")}
          >
            {label("manage", "Manage billing")}
          </button>
        </section>
      ) : null}
    </form>
  );
}
