"use client";

import { useState } from "react";
import { cn } from "@tymo/shared/cn";
import { Button } from "@tymo/ui";
import { useStaff } from "../StaffProvider";
import { useFinanceForm, type FinanceFormAction } from "../useFinanceForm";

/**
 * Demo payments only: run this member's next renewal now, as paid or
 * failed, to show what happens. Clearly marked so no one mistakes it for a
 * real control.
 */
export function SimulateRenewal({ membershipId, simulateAction }: { membershipId: string; simulateAction: FinanceFormAction }) {
  const { online } = useStaff();
  const [choice, setChoice] = useState<"paid" | "failed" | null>(null);
  // The result stays in the panel, so no toast as well.
  const [state, formAction, pending] = useFinanceForm(simulateAction, undefined, { quiet: true });

  return (
    <section aria-labelledby="simulate-title" className="rounded-card border-2 border-dashed border-[#d9a54a] bg-warn-soft p-4 sm:p-5">
      <p className="kicker text-[#6b4108]">Demo only</p>
      <h2 id="simulate-title" className="mt-1 text-[17px] font-bold tracking-[-0.01em] text-ink">
        Simulate next renewal
      </h2>
      <p className="mt-1 text-[14px] leading-snug text-[#6b4108]">Runs the next renewal now with demo payments. No real card is charged.</p>
      <form action={formAction} className="mt-4 grid grid-cols-2 gap-2">
        <input type="hidden" name="membershipId" value={membershipId} />
        <Button
          type="submit"
          name="outcome"
          value="paid"
          variant="ink"
          disabled={pending || !online}
          onClick={() => setChoice("paid")}
          aria-label="Simulate a paid renewal"
        >
          {pending && choice === "paid" ? "Running…" : "Paid"}
        </Button>
        <Button
          type="submit"
          name="outcome"
          value="failed"
          variant="ghost"
          disabled={pending || !online}
          onClick={() => setChoice("failed")}
          aria-label="Simulate a failed renewal"
        >
          {pending && choice === "failed" ? "Running…" : "Failed"}
        </Button>
      </form>
      <p role="status" className={cn("mt-3 text-[14px] font-medium", state?.ok ? "text-ok" : "text-danger", !state && "sr-only")}>
        {state?.message ?? ""}
      </p>
    </section>
  );
}
