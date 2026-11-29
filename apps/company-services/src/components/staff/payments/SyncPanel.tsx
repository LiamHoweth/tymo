"use client";

import { useActionState } from "react";
import type { FinanceActionResult } from "@tymo/shared/payments";
import { cn } from "@tymo/shared/cn";
import { Button } from "@tymo/ui";
import { useStaff } from "../StaffProvider";
import { SyncIcon } from "../icons";

/**
 * "Sync with Stripe" at the foot of the money card: when the numbers were
 * last checked, the button, and what the last sync said.
 */
export function SyncPanel({
  lastSyncedLabel,
  syncAction,
}: {
  /** "Nov 28, 4:05 PM" in the facility zone, or null if never synced. */
  lastSyncedLabel: string | null;
  syncAction: () => Promise<FinanceActionResult>;
}) {
  const { online } = useStaff();
  const [state, formAction, pending] = useActionState<FinanceActionResult | null, FormData>(async () => {
    try {
      return await syncAction();
    } catch {
      return { ok: false, error: "unavailable", message: "No connection. Nothing changed. Try again." };
    }
  }, null);

  return (
    <form action={formAction} className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 text-[13.5px] leading-snug">
        <p className="text-white/70">{lastSyncedLabel ? `Last synced with Stripe ${lastSyncedLabel}` : "Not synced with Stripe yet."}</p>
        <p role="status" className={cn("mt-0.5 font-medium", state?.ok ? "text-[#7ee2a8]" : "text-[#ff9aa5]", !state && "sr-only")}>
          {state?.message ?? ""}
        </p>
      </div>
      <Button type="submit" variant="ghostDark" size="sm" className="min-h-11 shrink-0 px-5" disabled={pending || !online}>
        <SyncIcon className={cn("h-4 w-4", pending && "animate-spin")} />
        {pending ? "Syncing…" : "Sync with Stripe"}
      </Button>
    </form>
  );
}
