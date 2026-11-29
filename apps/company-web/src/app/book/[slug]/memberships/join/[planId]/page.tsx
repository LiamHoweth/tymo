import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { listPublicPlans } from "@/app/_lib/memberships";
import { requireBookingAccess } from "@/app/_lib/public-preview";
import { FacilityFooter } from "@/components/booking/FacilityFooter";
import { BackLink, StepHeader } from "@/components/booking/StepChrome";
import { formatPhone } from "@tymo/shared/format";
import { JoinForm } from "@/components/memberships/JoinForm";
import { consentText, everyWords, planAmount, planPriceLine } from "@/components/memberships/copy";
import { readDetails } from "../../../_lib/checkout-store";
import { getFacility } from "../../../_lib/engine";
import { startMembership } from "../../actions";

export const metadata: Metadata = { title: "Join" };

/** Your details for a membership, with the recurring-charge consent, then the hosted checkout. */
export default async function JoinPlan(props: PageProps<"/book/[slug]/memberships/join/[planId]">) {
  requireBookingAccess();
  const { slug, planId } = await props.params;
  const [facility, result, kept] = await Promise.all([getFacility(slug), listPublicPlans(slug), readDetails()]);
  if (!facility || !result) notFound();
  const plan = result.plans.find((p) => p.id === planId);
  if (!plan) notFound();

  const plansHref = `/book/${slug}/memberships`;
  const every = everyWords(plan.interval, plan.intervalCount);
  const amount = planAmount(plan);

  return (
    <>
      <StepHeader
        facility={facility}
        kicker="Membership"
        title={[[{ text: "Your" }, { text: "details", outline: true }]]}
        back={<BackLink href={plansHref}>All plans</BackLink>}
      >
        You&apos;re joining <span className="font-semibold text-white">{plan.name}</span> at {facility.name} for{" "}
        <span className="whitespace-nowrap">{amount}</span> {every}.
      </StepHeader>
      <JoinForm
        action={startMembership.bind(null, slug, plan.id)}
        // Details typed during a booking on this device (kept for two hours).
        initial={{ name: kept?.name ?? "", email: kept?.email ?? "", phone: kept?.phone ? formatPhone(kept.phone) : "" }}
        plan={{
          name: plan.name,
          amount: planPriceLine(plan),
          renewLine: `Renews ${every} · Cancel anytime`,
          chargeNote: `Charged today when you pay, then ${every} until you cancel.`,
        }}
        consent={consentText(plan)}
        plansHref={plansHref}
      />
      <FacilityFooter facility={facility} barSpace />
    </>
  );
}
