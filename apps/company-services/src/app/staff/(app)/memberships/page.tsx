import type { Metadata } from "next";
import type { MembershipPlanView } from "@tymo/shared/payments";
import { requireStaff } from "@tymo/platform/auth/remote";
import { can } from "@tymo/platform/auth/permissions";
import { listMemberships, listPlans } from "@tymo/company/remote/memberships";
import { StatusTag } from "@tymo/ui";
import { Card, EmptyState, PageHeader, SectionTitle } from "@/components/staff/Page";
import { plural } from "@/components/staff/format";
import { Pager, TextLink } from "@/components/staff/payments/parts";
import { pageSummary } from "@/components/staff/payments/model";
import { MemberSearchForm, MemberTabs, MembershipTable } from "@/components/staff/memberships/parts";
import { PlanFormSheet } from "@/components/staff/memberships/PlanFormSheet";
import { PlanStatusButtons } from "@/components/staff/memberships/PlanStatusButtons";
import { membershipQuery, parseMembershipFilters, type MemberTab } from "@/components/staff/memberships/model";
import { facilityCurrency } from "../_lib/currency";
import { archivePlanAction, restorePlanAction, savePlanAction } from "./actions";

export const metadata: Metadata = { title: "Members" };

const PAGE_SIZE = 25;

/** Empty list copy per status tab (search has its own). */
const EMPTY_TAB: Record<MemberTab, string> = {
  all: "No members yet.",
  active: "No active members.",
  past_due: "No members with a failed payment.",
  canceled: "No cancelled memberships.",
  pending: "No one is waiting to finish paying.",
};

/** Front desk check and plan setup: who's a member, their status, and the plans on sale. */
export default async function MembershipsPage(props: PageProps<"/staff/memberships">) {
  const session = await requireStaff();
  const filters = parseMembershipFilters(await props.searchParams);
  const canEditPlans = can(session.role, "plans.manage");

  const [page, plans, currency] = await Promise.all([
    listMemberships(session, { ...filters, pageSize: PAGE_SIZE }),
    listPlans(session),
    canEditPlans ? facilityCurrency(session) : Promise.resolve("usd"),
  ]);

  const summary = pageSummary(page.page, page.pageSize, page.total);
  const noMembersAtAll = page.total === 0 && filters.status === "all" && !filters.q;
  const plansFirst = plans.length === 0;

  const plansCard = <PlansCard plans={plans} canEdit={canEditPlans} currency={currency} />;

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title={[{ text: "Members" }]}
        sub={
          page.counts.active > 0 || page.counts.past_due > 0
            ? `${page.counts.active} active${page.counts.past_due > 0 ? ` · ${page.counts.past_due} with a failed payment` : ""}`
            : undefined
        }
      />

      <div className="flex flex-col gap-5">
        {plansFirst ? plansCard : null}

        <section aria-label="Members" className="flex flex-col gap-3">
          <MemberTabs current={filters.status} counts={page.counts} q={filters.q} />
          <MemberSearchForm q={filters.q} status={filters.status} />
          <Card className="overflow-hidden">
            {page.items.length === 0 ? (
              <div className="p-4 sm:p-5">
                {noMembersAtAll ? (
                  <EmptyState compact title="No members yet.">
                    {plans.length === 0
                      ? canEditPlans
                        ? "Create a plan first. People who join online show up here."
                        : "The owner sets up membership plans. People who join online show up here."
                      : "People who join online show up here, with their status and renewal date."}
                  </EmptyState>
                ) : filters.q ? (
                  <EmptyState
                    compact
                    title={`No members match “${filters.q}”.`}
                    action={<TextLink href={`/staff/memberships${membershipQuery({ status: filters.status })}`}>Clear search</TextLink>}
                  >
                    Check the spelling, or search by email.
                  </EmptyState>
                ) : (
                  <EmptyState compact title={EMPTY_TAB[filters.status]} action={<TextLink href="/staff/memberships">See all members</TextLink>} />
                )}
              </div>
            ) : (
              <MembershipTable items={page.items} />
            )}
            <Pager summary={summary} noun="member" hrefFor={(n) => `/staff/memberships${membershipQuery(filters, n)}`} />
          </Card>
        </section>

        {plansFirst ? null : plansCard}
      </div>
    </div>
  );
}

function PlansCard({ plans, canEdit, currency }: { plans: MembershipPlanView[]; canEdit: boolean; currency: string }) {
  return (
    <Card className="p-4 sm:p-5">
      <div id="plans" className="scroll-mt-20" />
      <SectionTitle
        aside={
          canEdit ? (
            plans.length > 0 ? (
              <PlanFormSheet currency={currency} saveAction={savePlanAction} />
            ) : undefined
          ) : (
            "The owner edits plans"
          )
        }
      >
        Plans
      </SectionTitle>
      {plans.length === 0 ? (
        <EmptyState
          compact
          title="No plans yet."
          action={canEdit ? <PlanFormSheet currency={currency} saveAction={savePlanAction} triggerVariant="ink" /> : undefined}
        >
          {canEdit
            ? "Create a plan, like Adult monthly, so people can join and pay online."
            : "Plans the owner creates show here."}
        </EmptyState>
      ) : (
        <ul className="divide-y divide-line">
          {plans.map((plan) => (
            <li key={plan.id} className="flex flex-col gap-3 py-4 first:pt-1 last:pb-0 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[15.5px] font-semibold text-ink">{plan.name}</h3>
                  <StatusTag tone={plan.active ? "ok" : "neutral"}>{plan.active ? "On sale" : "Archived"}</StatusTag>
                </div>
                <p className="mt-0.5 text-[15px] font-semibold tabular-nums text-text">{plan.priceLabel}</p>
                {plan.description ? <p className="mt-1 max-w-prose text-[14px] leading-snug text-muted">{plan.description}</p> : null}
                <p className="mt-1 text-[13.5px] text-muted">{plural(plan.memberCount, "member")}</p>
              </div>
              {canEdit ? (
                <div className="flex shrink-0 flex-wrap items-start gap-2">
                  <PlanFormSheet plan={plan} currency={currency} saveAction={savePlanAction} />
                  <PlanStatusButtons plan={plan} archiveAction={archivePlanAction} restoreAction={restorePlanAction} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
