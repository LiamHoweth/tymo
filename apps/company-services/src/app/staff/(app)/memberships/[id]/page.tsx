import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { formatPhone } from "@tymo/shared/format";
import { requireStaff } from "@tymo/platform/auth/remote";
import { can } from "@tymo/platform/auth/permissions";
import { getMembership } from "@tymo/company/remote/memberships";
import { Notice, buttonClass } from "@tymo/ui";
import { Card, DetailRow, EmptyState, PageHeader, SectionTitle } from "@/components/staff/Page";
import { MailIcon, PhoneIcon } from "@/components/staff/icons";
import { ExternalLink, TransactionTable } from "@/components/staff/payments/parts";
import { MemberStatus } from "@/components/staff/memberships/parts";
import { MembershipActions } from "@/components/staff/memberships/MembershipActions";
import { SimulateRenewal } from "@/components/staff/memberships/SimulateRenewal";
import { cancelMembershipAction, resumeMembershipAction, simulateRenewalAction } from "../actions";

export const metadata: Metadata = { title: "Member" };

export default async function MembershipPage(props: PageProps<"/staff/memberships/[id]">) {
  const session = await requireStaff();
  const { id } = await props.params;
  if (!id || id.length > 100) notFound();
  const m = await getMembership(session, id);
  if (!m) notFound();

  const tel = m.memberPhone.replace(/[^\d+]/g, "");
  const canSeePayments = can(session.role, "finance.view");
  const renewal = m.cancelAtPeriodEnd && m.endsLocal ? `Ends ${m.endsLocal}` : m.renewsLocal ? `Renews ${m.renewsLocal}` : null;
  const period =
    m.currentPeriodStartLocal && m.currentPeriodEndLocal ? `${m.currentPeriodStartLocal} to ${m.currentPeriodEndLocal}` : null;

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        back={{ href: "/staff/memberships", label: "Members" }}
        kicker={
          <span className="flex flex-wrap items-center gap-2">
            <MemberStatus item={m} />
            <span>{m.planName}</span>
          </span>
        }
        title={[{ text: m.memberName }]}
        sub={
          <>
            <span className="font-semibold tabular-nums text-ink">{m.priceLabel}</span>
            {renewal ? ` · ${renewal}` : ""}
          </>
        }
      />

      {m.lastPaymentError ? (
        <Notice tone="danger" title="The last payment didn't go through." className="mb-4">
          {m.lastPaymentError}
        </Notice>
      ) : null}

      <div className="flex flex-col gap-4 lg:grid lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start lg:gap-6">
        <div className="contents lg:sticky lg:top-20 lg:col-start-2 lg:row-start-1 lg:flex lg:flex-col lg:gap-4">
          {m.canManage ? (
            <div className="order-3 lg:order-none">
              <MembershipActions membership={m} cancelAction={cancelMembershipAction} resumeAction={resumeMembershipAction} />
            </div>
          ) : null}
          {m.canSimulate ? (
            <div className="order-4 lg:order-none">
              <SimulateRenewal membershipId={m.id} simulateAction={simulateRenewalAction} />
            </div>
          ) : null}
          {m.stripeDashboardUrl && m.canManage ? (
            <div className="order-7 lg:order-none">
              <ExternalLink href={m.stripeDashboardUrl} className="w-full">
                Open in Stripe Dashboard
              </ExternalLink>
            </div>
          ) : null}
        </div>

        <div className="contents lg:col-start-1 lg:row-start-1 lg:flex lg:flex-col lg:gap-4">
          <Card className="order-1 p-4 sm:p-5 lg:order-none">
            <SectionTitle>Contact</SectionTitle>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              {tel ? (
                <a href={`tel:${tel}`} className={buttonClass({ variant: "ghost", size: "sm" }, "min-h-11 justify-start px-4 sm:justify-center")}>
                  <PhoneIcon className="h-4 w-4" />
                  <span className="sr-only">Call </span>
                  {formatPhone(m.memberPhone)}
                </a>
              ) : null}
              <a
                href={`mailto:${m.memberEmail}`}
                className={buttonClass({ variant: "ghost", size: "sm" }, "min-h-11 min-w-0 justify-start px-4 sm:justify-center")}
              >
                <MailIcon className="h-4 w-4" />
                <span className="sr-only">Email </span>
                <span className="truncate">{m.memberEmail}</span>
              </a>
            </div>
          </Card>

          <Card className="order-2 px-4 py-2 sm:px-5 lg:order-none">
            <dl className="divide-y divide-line">
              <DetailRow label="Status">{m.statusLabel}</DetailRow>
              <DetailRow label="Plan">
                {m.planName} <span className="tabular-nums text-muted">· {m.priceLabel}</span>
              </DetailRow>
              {m.renewsLocal && !m.cancelAtPeriodEnd ? <DetailRow label="Renews">{m.renewsLocal}</DetailRow> : null}
              {m.endsLocal ? <DetailRow label={m.status === "canceled" ? "Ended" : "Ends"}>{m.endsLocal}</DetailRow> : null}
              {period ? <DetailRow label="Current period">{period}</DetailRow> : null}
              <DetailRow label="Member since">{m.startedLocal}</DetailRow>
            </dl>
          </Card>

          <Card className="order-5 overflow-hidden lg:order-none">
            <div className="px-4 pt-4 sm:px-5 sm:pt-5">
              <SectionTitle aside={m.payments.length > 0 ? `${m.payments.length}` : undefined}>Payments</SectionTitle>
            </div>
            {m.payments.length === 0 ? (
              <div className="px-4 pb-4 sm:px-5 sm:pb-5">
                <EmptyState compact title="No payments yet.">
                  The first payment shows here once checkout is finished.
                </EmptyState>
              </div>
            ) : (
              <TransactionTable items={m.payments} linkable={canSeePayments} />
            )}
          </Card>

          <Card className="order-6 p-4 sm:p-5 lg:order-none">
            <SectionTitle>History</SectionTitle>
            {m.history.length === 0 ? (
              <p className="text-[14.5px] text-muted">Nothing yet.</p>
            ) : (
              <ol className="relative ml-1.5 border-l-2 border-line">
                {m.history.map((h, i) => (
                  <li key={`${h.whenLocal}-${i}`} className="relative pb-4 pl-5 last:pb-0">
                    <span aria-hidden className="absolute -left-[7px] top-1.5 h-3 w-3 rounded-full border-2 border-white bg-ink" />
                    <p className="text-[15px] font-semibold leading-snug text-ink">{h.text}</p>
                    <p className="text-[13.5px] text-muted">{h.whenLocal}</p>
                  </li>
                ))}
              </ol>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
