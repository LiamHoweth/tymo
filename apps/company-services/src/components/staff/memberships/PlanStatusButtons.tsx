"use client";

import { useState } from "react";
import type { MembershipPlanView } from "@tymo/shared/payments";
import { Button, Sheet } from "@tymo/ui";
import { useStaff } from "../StaffProvider";
import { useFinanceForm, type FinanceFormAction } from "../useFinanceForm";

/** Owner: "Stop selling" (with a confirm) or, for an archived plan, "Sell again". */
export function PlanStatusButtons({
  plan,
  archiveAction,
  restoreAction,
}: {
  plan: MembershipPlanView;
  archiveAction: FinanceFormAction;
  restoreAction: FinanceFormAction;
}) {
  const { online } = useStaff();
  const [open, setOpen] = useState(false);
  const [archiveState, archive, archiving] = useFinanceForm(archiveAction, () => setOpen(false));
  const [restoreState, restore, restoring] = useFinanceForm(restoreAction);

  if (!plan.active) {
    return (
      <form action={restore} className="flex flex-col items-start gap-1">
        <input type="hidden" name="planId" value={plan.id} />
        <Button type="submit" variant="ghost" size="sm" className="min-h-11 px-4" disabled={restoring || !online}>
          {restoring ? "Saving…" : "Sell again"}
        </Button>
        {restoreState && !restoreState.ok ? (
          <p role="alert" className="text-[13px] font-medium text-danger">
            {restoreState.message}
          </p>
        ) : null}
      </form>
    );
  }

  return (
    <>
      <Button variant="danger" size="sm" className="min-h-11 px-4" onClick={() => setOpen(true)}>
        Stop selling<span className="sr-only"> {plan.name}</span>
      </Button>
      <Sheet open={open} onClose={() => setOpen(false)} title={`Stop selling ${plan.name}?`}>
        <form action={archive} className="flex flex-col gap-4">
          <input type="hidden" name="planId" value={plan.id} />
          <p className="text-[15px] leading-snug text-text">
            New people can&apos;t join this plan.{" "}
            {plan.memberCount === 0
              ? "No one is on it right now."
              : plan.memberCount === 1
                ? "The one current member keeps renewing until they or you cancel."
                : `The ${plan.memberCount} current members keep renewing until they or you cancel.`}{" "}
            You can sell it again later.
          </p>
          {archiveState && !archiveState.ok ? (
            <p role="alert" className="text-[14px] font-medium text-danger">
              {archiveState.message}
            </p>
          ) : null}
          <div className="flex flex-col gap-2">
            <Button type="submit" variant="ink" block disabled={archiving || !online}>
              {archiving ? "Saving…" : "Stop selling"}
            </Button>
            <Button variant="ghost" block onClick={() => setOpen(false)} disabled={archiving}>
              Keep selling
            </Button>
          </div>
        </form>
      </Sheet>
    </>
  );
}
