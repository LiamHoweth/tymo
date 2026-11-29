import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Button, ButtonLink, Notice } from "@tymo/ui";
import type { PublicPlan } from "@tymo/shared/payments";
import { intervalLabel } from "@tymo/shared/money";
import { listPublicPlans } from "@/app/_lib/memberships";
import { publicPreview } from "@/app/_lib/public-preview";
import { FacilityFooter } from "@/components/booking/FacilityFooter";
import { ArrowRight } from "@/components/booking/icons";
import { BackLink, StepHeader } from "@/components/booking/StepChrome";
import { firstParam, planAmount, reachTheDesk } from "@/components/memberships/copy";
import { capitalize } from "@/components/booking/copy";
import { getFacility } from "../_lib/engine";

export const metadata: Metadata = { title: "Memberships" };

/** The plans a facility sells: name, what it includes, and the recurring price. */
export default async function MembershipPlans(props: PageProps<"/book/[slug]/memberships">) {
  const { slug } = await props.params;
  const search = await props.searchParams;
  const [facility, result] = await Promise.all([getFacility(slug), listPublicPlans(slug)]);
  if (!facility || !result) notFound();

  const { plans } = result;
  const canceled = firstParam(search.canceled) === "1" && !publicPreview;

  return (
    <>
      <StepHeader
        facility={facility}
        kicker={publicPreview ? "Membership preview" : "Memberships"}
        title={[[{ text: "Membership" }], [{ text: "plans", outline: true }]]}
        back={<BackLink href={`/book/${slug}`}>{publicPreview ? "Fields and times" : "Book a field"}</BackLink>}
      >
        {plans.length
          ? "You pay when you join, then automatically each billing period until you cancel. You can cancel anytime from your member page."
          : null}
      </StepHeader>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pb-16 pt-6 sm:px-6 lg:pt-10">
        <div className="rise-in max-w-3xl space-y-5">
          {canceled ? (
            <Notice live="polite" title="Checkout cancelled. You weren't charged.">
              Pick a plan when you&apos;re ready.
            </Notice>
          ) : null}

          {publicPreview && plans.length ? (
            <Notice tone="warn" title="Joining is turned off in this preview.">
              These plans and prices are samples for a fictional facility. No one can sign up or pay here.
            </Notice>
          ) : null}

          {plans.length ? (
            <ul aria-label="Plans" className="overflow-hidden rounded-[24px] border border-line">
              {plans.map((plan, i) => (
                <PlanRow key={plan.id} plan={plan} slug={slug} striped={i % 2 === 1} />
              ))}
            </ul>
          ) : (
            <Notice title={`${facility.name} isn't selling memberships online right now.`}>
              {publicPreview
                ? "There are no sample plans in this preview."
                : `To ask about a membership, ${reachTheDesk(facility)}.`}
            </Notice>
          )}

          {plans.length ? null : (
            <ButtonLink href={`/book/${slug}`} variant="ink">
              {publicPreview ? "Back to the preview" : "Book a field instead"}
            </ButtonLink>
          )}

          {plans.length && !publicPreview ? (
            <p className="text-[14px] leading-relaxed text-muted">
              Questions before you join? {capitalize(reachTheDesk(facility))}.
            </p>
          ) : null}
        </div>
      </main>
      <FacilityFooter facility={facility} />
    </>
  );
}

function PlanRow({ plan, slug, striped }: { plan: PublicPlan; slug: string; striped: boolean }) {
  const every = intervalLabel(plan.interval, plan.intervalCount);
  return (
    <li className={striped ? "bg-paper" : "bg-white"}>
      <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center sm:gap-6 sm:px-7 sm:py-6">
        <div className="min-w-0 flex-1">
          <h2 className="display text-[clamp(1.25rem,4.4vw,1.75rem)] leading-tight text-ink [overflow-wrap:anywhere]">
            {plan.name}
          </h2>
          {plan.description ? (
            <p className="mt-2 whitespace-pre-line text-[15px] leading-relaxed text-muted">{plan.description}</p>
          ) : null}
        </div>
        <div className="flex items-center justify-between gap-4 sm:flex-col sm:items-end sm:justify-center sm:gap-3">
          <p className="tabular-nums text-text">
            <span className="text-[22px] font-bold">{planAmount(plan)}</span>
            <span className="text-[15px] text-muted">{every.startsWith("/") ? every : ` ${every}`}</span>
          </p>
          {publicPreview ? (
            <Button variant="ghost" disabled>
              Join
            </Button>
          ) : (
            <ButtonLink href={`/book/${slug}/memberships/join/${plan.id}`} aria-label={`Join ${plan.name}`}>
              Join
              <ArrowRight className="h-[18px] w-[18px]" />
            </ButtonLink>
          )}
        </div>
      </div>
    </li>
  );
}
