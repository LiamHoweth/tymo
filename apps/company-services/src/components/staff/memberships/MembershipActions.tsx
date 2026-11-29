"use client";

import { useState } from "react";
import type { MembershipDetail } from "@tymo/shared/payments";
import { Button, Sheet } from "@tymo/ui";
import { useStaff } from "../StaffProvider";
import { firstName, possessive } from "../format";
import { useFinanceForm, type FinanceFormAction } from "../useFinanceForm";
import { isCancellable } from "./model";

type When = "period_end" | "now";

/**
 * Owner panel on a member's page. Live memberships: cancel at the end of
 * the period or now (each with a confirm). A pending cancel: keep it.
 */
export function MembershipActions({
  membership,
  cancelAction,
  resumeAction,
}: {
  membership: Pick<
    MembershipDetail,
    "id" | "memberName" | "status" | "cancelAtPeriodEnd" | "renewsLocal" | "endsLocal" | "currentPeriodEndLocal"
  >;
  cancelAction: FinanceFormAction;
  resumeAction: FinanceFormAction;
}) {
  const { online } = useStaff();
  const [confirming, setConfirming] = useState<When | null>(null);
  const [cancelState, cancel, cancelling] = useFinanceForm(cancelAction, () => setConfirming(null));
  const [resumeState, resume, resuming] = useFinanceForm(resumeAction);

  const first = firstName(membership.memberName);
  const periodEnd = membership.currentPeriodEndLocal ?? membership.renewsLocal ?? membership.endsLocal;
  const live = isCancellable(membership.status);
  if (!live && !membership.cancelAtPeriodEnd) return null;

  return (
    <section aria-label="Membership actions" className="ink-card rounded-card p-5 sm:p-6">
      {membership.cancelAtPeriodEnd ? (
        <>
          <p className="kicker text-white/60">Cancelling</p>
          <p className="mt-2 text-[15px] leading-snug text-white/80">
            {possessive(first)} membership ends {membership.endsLocal ?? periodEnd ?? "at the end of the period"} and won&apos;t renew.
          </p>
          <div className="mt-5 flex flex-col gap-2">
            <form action={resume}>
              <input type="hidden" name="membershipId" value={membership.id} />
              <Button type="submit" variant="white" block disabled={resuming || !online}>
                {resuming ? "Saving…" : "Keep membership"}
              </Button>
            </form>
            <Button variant="ghostDark" block disabled={!online} onClick={() => setConfirming("now")}>
              Cancel now
            </Button>
          </div>
          {resumeState && !resumeState.ok ? (
            <p role="alert" className="mt-3 text-[14px] font-medium text-[#ff9aa5]">
              {resumeState.message}
            </p>
          ) : null}
        </>
      ) : (
        <>
          <p className="kicker text-white/60">Need to cancel?</p>
          <p className="mt-2 text-[15px] leading-snug text-white/75">
            Cancelling stops renewals. {first} stays a member until {periodEnd ?? "the period ends"}, unless you cancel now.
          </p>
          <div className="mt-5 flex flex-col gap-2">
            <Button variant="ghostDark" block disabled={!online} onClick={() => setConfirming("period_end")}>
              Cancel at end of period
            </Button>
            <Button variant="ghostDark" block disabled={!online} onClick={() => setConfirming("now")}>
              Cancel now
            </Button>
          </div>
        </>
      )}

      <Sheet
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        title={confirming === "now" ? `Cancel ${possessive(first)} membership now?` : "Cancel at the end of the period?"}
      >
        <form action={cancel} className="flex flex-col gap-4">
          <input type="hidden" name="membershipId" value={membership.id} />
          <input type="hidden" name="when" value={confirming ?? "period_end"} />
          {confirming === "now" ? (
            <div className="flex flex-col gap-2 text-[15px] leading-snug text-text">
              <p>It ends today and won&apos;t renew.</p>
              <p className="rounded-xl bg-paper px-4 py-3">
                <span className="font-semibold">No refund is issued automatically.</span> To give money back, open the last payment under
                Payments and refund it.
              </p>
            </div>
          ) : (
            <p className="text-[15px] leading-snug text-text">
              {first} stays a member until {periodEnd ?? "the current period ends"}. After that it won&apos;t renew, and {possessive(first)} card
              isn&apos;t charged again. You can keep the membership any time before then.
            </p>
          )}
          {cancelState && !cancelState.ok ? (
            <p role="alert" className="text-[14px] font-medium text-danger">
              {cancelState.message}
            </p>
          ) : null}
          <div className="flex flex-col gap-2">
            <Button type="submit" variant="ink" block disabled={cancelling || !online}>
              {cancelling ? "Cancelling…" : confirming === "now" ? "Cancel now" : "Cancel at end of period"}
            </Button>
            <Button variant="ghost" block onClick={() => setConfirming(null)} disabled={cancelling}>
              Keep membership
            </Button>
          </div>
        </form>
      </Sheet>
    </section>
  );
}
