import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { ButtonLink, Display, Notice, Spark, StatusTag } from "@tymo/ui";
import type { PublicMembershipView } from "@tymo/shared/payments";
import { getPublicMembership } from "@/app/_lib/memberships";
import { requireBookingAccess } from "@/app/_lib/public-preview";
import { FacilityFooter } from "@/components/booking/FacilityFooter";
import { FacilityMark } from "@/components/booking/FacilityMark";
import { BillingActions } from "@/components/memberships/BillingActions";
import { ConfirmingStatus } from "@/components/memberships/ConfirmingStatus";
import {
  cleanSessionId,
  firstParam,
  headlineLines,
  membershipContactLine,
  reachTheDesk,
  statusTagTone,
} from "@/components/memberships/copy";
import { getFacility } from "../../../_lib/engine";
import { openBillingPortal } from "../../actions";

// The URL is the key to this membership: keep it out of search results and referrers.
export const metadata: Metadata = {
  title: "Your membership",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

const ENDED: PublicMembershipView["status"][] = ["canceled", "expired", "incomplete_expired"];

/**
 * The member's private page. Status, headline and detail come straight
 * from the server's view, which only reports a payment once the provider
 * has confirmed it; this page never infers success from the return URL.
 */
export default async function MemberPage(props: PageProps<"/book/[slug]/memberships/m/[token]">) {
  requireBookingAccess();
  const { slug, token } = await props.params;
  const search = await props.searchParams;
  const checkoutSessionId = cleanSessionId(search.session_id);
  const [facility, view] = await Promise.all([getFacility(slug), getPublicMembership(slug, token, checkoutSessionId)]);
  if (!facility || !view) notFound();

  const portalDemo = firstParam(search.portal) === "demo";
  const ended = ENDED.includes(view.status);
  const contact = view.facility;
  const plansHref = `/book/${slug}/memberships`;

  return (
    <>
      <main className="flex flex-1 flex-col">
        <header className="court-grid text-white">
          <div className="mx-auto max-w-6xl px-4 pb-10 pt-3 sm:px-6 lg:pb-16">
            <Link href={`/book/${slug}`} className="inline-flex min-h-11 items-center gap-2.5">
              <FacilityMark facility={facility} size="sm" />
              <span className="text-[14px] font-semibold">{facility.name}</span>
            </Link>
            <div className="rise-in mt-8 lg:mt-14">
              <Spark className="mb-5 h-7 w-7" />
              <p className="kicker mb-4 text-white/70">Your membership</p>
              <Display size="lg" lines={headlineLines(view.headline)} className="max-w-4xl [overflow-wrap:anywhere]" />
            </div>
          </div>
        </header>

        <div className="mx-auto grid w-full max-w-6xl flex-1 gap-8 px-4 py-8 sm:px-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start lg:gap-12 lg:py-14">
          <section aria-labelledby="membership-card-title" className="lg:sticky lg:top-6 lg:col-start-2 lg:row-start-1">
            <div className="ink-card rounded-[24px] p-5 sm:p-6">
              <StatusTag tone={statusTagTone(view.statusTone)}>{view.statusLabel}</StatusTag>
              <h2 id="membership-card-title" className="display mt-5 text-[1.75rem] leading-[0.95] [overflow-wrap:anywhere]">
                {view.planName}
              </h2>
              <p className="mt-3 text-[18px] font-bold tabular-nums">{view.priceLabel}</p>
              <dl className="mt-5 divide-y divide-white/10 border-t border-white/10 text-[14px]">
                {view.renewsLocal && !view.cancelAtPeriodEnd ? <CardRow label="Renews">{view.renewsLocal}</CardRow> : null}
                {view.endsLocal ? <CardRow label="Ends">{view.endsLocal}</CardRow> : null}
                <CardRow label="Name">{view.memberName}</CardRow>
                <CardRow label="Email">{view.memberEmail}</CardRow>
              </dl>
            </div>
          </section>

          <div className="rise-in min-w-0 space-y-6 lg:col-start-1 lg:row-start-1">
            {portalDemo ? (
              <Notice live="polite" title="This is a demo, so no billing page opened.">
                Once {facility.name} connects Stripe, Manage billing opens Stripe&apos;s secure billing page, where you
                can change your card, see receipts, or cancel.
              </Notice>
            ) : null}

            <section aria-label="Status" className="space-y-4">
              {view.detail ? <p className="text-[17px] leading-relaxed text-text">{view.detail}</p> : null}
              {view.confirming ? <ConfirmingStatus helpLine={reachTheDesk(contact)} /> : null}
            </section>

            {view.confirming ? null : (
              <BillingActions
                action={openBillingPortal.bind(null, slug, token)}
                needsPaymentUpdate={view.needsPaymentUpdate}
                canManageBilling={view.canManageBilling}
                facilityName={facility.name}
                helpLine={reachTheDesk(contact)}
              />
            )}

            {ended ? (
              <ButtonLink href={plansHref} variant="ink">
                See membership plans
              </ButtonLink>
            ) : null}

            <div className="space-y-2 text-[14px] leading-relaxed text-muted">
              {ended ? null : <p>Save this page&apos;s link. It&apos;s how you manage your membership.</p>}
              <p>{membershipContactLine(contact)}</p>
            </div>
          </div>
        </div>
      </main>
      <FacilityFooter facility={facility} />
    </>
  );
}

function CardRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-4 py-3">
      <dt className="w-16 shrink-0 text-white/55">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-white">{children}</dd>
    </div>
  );
}
