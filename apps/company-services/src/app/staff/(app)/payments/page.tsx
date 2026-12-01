import { unstable_rethrow } from "next/navigation";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import type { ConnectStatusView, FinanceSummary } from "@tymo/shared/payments";
import { formatMoney } from "@tymo/shared/money";
import { requireStaff } from "@tymo/platform/auth/remote";
import { can } from "@tymo/platform/auth/permissions";
import { getConnectStatus, getFinanceSummary } from "@tymo/company/remote/finance";
import { ButtonLink, PillLink } from "@tymo/ui";
import { Card, EmptyState, Notice, PageHeader, SectionTitle } from "@/components/staff/Page";
import { ChevronRight } from "@/components/staff/icons";
import { listJoin, plural } from "@/components/staff/format";
import {
  DemoBadge,
  DisputeRow,
  OwnerOnlyState,
  PayoutRow,
  TextLink,
  TransactionMiniList,
} from "@/components/staff/payments/parts";
import { SyncPanel } from "@/components/staff/payments/SyncPanel";
import { PERIODS, currencyCode, formatInstant, minusMoney, parsePeriod, periodHref, periodRange } from "@/components/staff/payments/model";
import { facilityTimeZone } from "../_lib/facility";
import { syncWithStripeAction } from "./actions";

export const metadata: Metadata = { title: "Payments" };

/** Connect status is a convenience here (dispute links); the page loads without it. */
async function connectStatusOrNull(session: Awaited<ReturnType<typeof requireStaff>>): Promise<ConnectStatusView | null> {
  try {
    return await getConnectStatus(session);
  } catch (err) {
    unstable_rethrow(err);
    console.error("[payments] connect status unavailable", err);
    return null;
  }
}

export default async function PaymentsPage(props: PageProps<"/staff/payments">) {
  const session = await requireStaff();
  if (!can(session.role, "finance.view")) return <OwnerOnlyState title="Payments" />;

  const preset = parsePeriod(await props.searchParams);
  const [summary, connect, zone] = await Promise.all([
    getFinanceSummary(session, { preset }),
    connectStatusOrNull(session),
    facilityTimeZone(session),
  ]);
  const cur = summary.currency;
  const needsResponse = summary.disputes.items.filter((d) => d.needsResponse).length;

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title={[{ text: "Payments" }]}
        actions={
          <>
            <ButtonLink href="/staff/payments/transactions" variant="ghost" size="sm" className="min-h-11 px-4">
              Transactions
            </ButtonLink>
            <ButtonLink href="/staff/payments/payouts" variant="ghost" size="sm" className="min-h-11 px-4">
              Payouts
            </ButtonLink>
          </>
        }
      />

      {summary.mode === "fake" ? <DemoBadge className="mb-4" /> : null}

      <div className="flex flex-col gap-3 empty:hidden">
        {!summary.payoutsReady ? (
          <Notice
            tone="warn"
            title="Payouts aren't set up yet."
            action={
              <ButtonLink href="/staff/settings" variant="ink" size="sm" className="min-h-11 px-4">
                Open Settings
              </ButtonLink>
            }
          >
            Finish payout setup with Stripe so payments can reach your bank.
          </Notice>
        ) : null}
        {needsResponse > 0 ? (
          <Notice
            tone="warn"
            title={`${plural(needsResponse, "dispute")} ${needsResponse === 1 ? "needs" : "need"} a response.`}
            action={
              <ButtonLink href="#disputes" variant="ghost" size="sm" className="min-h-11 px-4">
                See disputes
              </ButtonLink>
            }
          >
            Send evidence in Stripe by the due date, or the money goes back to the customer.
          </Notice>
        ) : null}
        {summary.otherCurrencies.length > 0 ? (
          <Notice title="Some payments are in other currencies.">
            Totals here only count {currencyCode(cur)} payments. Payments in {listJoin(summary.otherCurrencies.map(currencyCode))} are in{" "}
            <Link href="/staff/payments/transactions" className="font-semibold text-brand underline-offset-4 hover:underline">
              Transactions
            </Link>
            .
          </Notice>
        ) : null}
      </div>

      <nav aria-label="Period" className="-mx-4 mt-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0">
        <ul className="flex w-max gap-2">
          {PERIODS.map((p) => (
            <li key={p.value}>
              <PillLink href={periodHref(p.value)} selected={p.value === preset} scroll={false} className="whitespace-nowrap">
                {p.label}
              </PillLink>
            </li>
          ))}
        </ul>
      </nav>

      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-6">
        <NetCard summary={summary} lastSyncedLabel={formatInstant(summary.lastSyncedAt, zone)} />
        <div className="flex flex-col gap-4">
          <OutstandingCard summary={summary} />
          <MembersCard summary={summary} />
        </div>
      </div>

      <div className="mt-4 grid gap-4 lg:mt-6 lg:grid-cols-2 lg:gap-6">
        <Card className="overflow-hidden">
          <div className="px-4 pt-4 sm:px-5 sm:pt-5">
            <SectionTitle
              aside={
                summary.failedPayments.count > 0 ? (
                  <TextLink href="/staff/payments/transactions?status=failed">See all {summary.failedPayments.count}</TextLink>
                ) : undefined
              }
            >
              Failed payments
            </SectionTitle>
          </div>
          {summary.failedPayments.recent.length === 0 ? (
            <div className="px-4 pb-4 sm:px-5 sm:pb-5">
              <EmptyState compact title="No failed payments.">
                Declined cards and failed renewals in this period show up here.
              </EmptyState>
            </div>
          ) : (
            <div className="pb-1">
              <TransactionMiniList items={summary.failedPayments.recent.slice(0, 5)} />
            </div>
          )}
        </Card>

        <Card className="p-4 sm:p-5">
          <div id="disputes" className="scroll-mt-20" />
          <SectionTitle
            aside={summary.disputes.openCount > 0 ? <span className="tabular-nums">{formatMoney(summary.disputes.openCents, cur)} open</span> : undefined}
          >
            Disputes
          </SectionTitle>
          {summary.disputes.items.length === 0 ? (
            <EmptyState compact title="No open disputes.">
              If a customer disputes a charge with their bank, it shows here with the date Stripe needs your evidence by.
            </EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {summary.disputes.items.map((d) => (
                <DisputeRow key={d.id} dispute={d} stripeUrl={connect?.dashboardUrl ?? null} />
              ))}
            </ul>
          )}
        </Card>

        <Card className="p-4 sm:p-5">
          <SectionTitle aside={<TextLink href="/staff/memberships">Members</TextLink>}>Upcoming renewals</SectionTitle>
          {summary.upcomingRenewals.length === 0 ? (
            <EmptyState compact title="No renewals coming up.">
              Active memberships show here before they renew.
            </EmptyState>
          ) : (
            <ul className="-mx-4 divide-y divide-line sm:-mx-5">
              {summary.upcomingRenewals.map((r) => (
                <li key={r.membershipId}>
                  <Link
                    href={`/staff/memberships/${r.membershipId}`}
                    className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-paper/60 sm:px-5"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-[15px] font-semibold text-ink">{r.memberName}</span>
                      <span className="block truncate text-[13.5px] text-muted">{r.planName}</span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="block text-[15px] font-semibold tabular-nums text-ink">{formatMoney(r.amountCents, r.currency)}</span>
                      <span className="block text-[13.5px] text-muted">Renews {r.renewsLocal}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card className="p-4 sm:p-5">
          <SectionTitle aside={<TextLink href="/staff/payments/payouts">All payouts</TextLink>}>Payouts</SectionTitle>
          {summary.payouts.inTransitCents > 0 ? (
            <p className="mb-3 rounded-xl bg-paper px-3.5 py-2.5 text-[14px] text-text">
              <span className="font-semibold tabular-nums">{formatMoney(summary.payouts.inTransitCents, cur)}</span> on the way to your bank
            </p>
          ) : null}
          {summary.payouts.recent.length === 0 ? (
            <EmptyState compact title="No payouts yet.">
              {summary.payoutsReady
                ? "Stripe sends your balance to your bank on a regular schedule. Each payout shows here."
                : "Payouts start once payout setup is finished in Settings."}
            </EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {summary.payouts.recent.slice(0, 5).map((p) => (
                <PayoutRow key={p.id} payout={p} />
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

function StatementRow({ label, value, hint }: { label: ReactNode; value: string; hint?: ReactNode }) {
  return (
    <div className="py-3">
      <div className="flex items-baseline justify-between gap-4">
        <dt className="flex flex-wrap items-center gap-2 text-[14.5px] text-white/80">{label}</dt>
        <dd className="shrink-0 text-[15px] font-semibold tabular-nums">{value}</dd>
      </div>
      {hint ? <p className="mt-0.5 text-[13px] text-white/55">{hint}</p> : null}
    </div>
  );
}

/** The dark statement card: net for the period, how it adds up, and the Stripe sync. */
function NetCard({ summary, lastSyncedLabel }: { summary: FinanceSummary; lastSyncedLabel: string | null }) {
  const cur = summary.currency;
  const { from, to, label } = summary.period;
  const range = periodRange(from, to);
  return (
    <section aria-labelledby="net-title" className="ink-card rounded-card p-5 sm:p-6">
      <p id="net-title" className="kicker text-white/60">
        Net · {label}
      </p>
      <p className="mt-2 text-[40px] font-bold leading-none tracking-[-0.02em] tabular-nums sm:text-[48px]">{formatMoney(summary.netCents, cur)}</p>
      <p className="mt-2 text-[14.5px] text-white/70">
        {plural(summary.paymentCount, "payment")}
        {range ? ` · ${range}` : ""}
      </p>

      <dl className="mt-5 divide-y divide-white/10 border-y border-white/10">
        <StatementRow
          label="Gross"
          value={formatMoney(summary.grossCents, cur)}
          hint={
            <span className="tabular-nums">
              Bookings {formatMoney(summary.bookingGrossCents, cur)} · Memberships {formatMoney(summary.membershipGrossCents, cur)}
            </span>
          }
        />
        <StatementRow label="Refunds" value={minusMoney(summary.refundedCents, cur)} />
        <StatementRow
          label={
            <>
              Processing fees
              {summary.processingFeesEstimated ? (
                <span className="rounded-full border border-white/30 px-2 py-0.5 text-[11px] font-bold uppercase tracking-[0.06em] text-white/75">
                  Estimated
                </span>
              ) : null}
            </>
          }
          value={minusMoney(summary.processingFeeCents, cur)}
          hint={summary.processingFeesEstimated ? "Stripe hasn't reported every fee yet." : undefined}
        />
        <StatementRow label="Tymo fees" value={minusMoney(summary.platformFeeCents, cur)} />
      </dl>

      <div className="mt-4">
        <SyncPanel lastSyncedLabel={lastSyncedLabel} syncAction={syncWithStripeAction} />
      </div>
    </section>
  );
}

function OutstandingRow({ href, title, sub, value }: { href: string; title: string; sub: string; value: string }) {
  return (
    <li>
      <Link href={href} className="-mx-2 flex min-h-11 items-center gap-3 rounded-xl px-2 py-2.5 hover:bg-paper/70">
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-semibold text-ink">{title}</span>
          <span className="block text-[13.5px] text-muted">{sub}</span>
        </span>
        <span className="text-[15px] font-semibold tabular-nums text-ink">{value}</span>
        <ChevronRight className="h-4 w-4 text-muted" />
      </Link>
    </li>
  );
}

function OutstandingCard({ summary }: { summary: FinanceSummary }) {
  const { heldCents, heldCount, pastDueCents, pastDueCount } = summary.outstanding;
  const cur = summary.currency;
  return (
    <Card className="p-4 sm:p-5">
      <SectionTitle>Outstanding</SectionTitle>
      {heldCount === 0 && pastDueCount === 0 ? (
        <p className="text-[14.5px] leading-snug text-muted">Nothing outstanding. No cards waiting on approval and no failed renewals.</p>
      ) : (
        <ul className="divide-y divide-line">
          {heldCount > 0 ? (
            <OutstandingRow
              href="/staff"
              title="Held for approval"
              sub={`${plural(heldCount, "request")} waiting`}
              value={formatMoney(heldCents, cur)}
            />
          ) : null}
          {pastDueCount > 0 ? (
            <OutstandingRow
              href="/staff/memberships?status=past_due"
              title="Failed renewals"
              sub={`${plural(pastDueCount, "member")}, still retrying`}
              value={formatMoney(pastDueCents, cur)}
            />
          ) : null}
        </ul>
      )}
    </Card>
  );
}

function MembersCard({ summary }: { summary: FinanceSummary }) {
  return (
    <Card className="p-4 sm:p-5">
      <SectionTitle aside={<TextLink href="/staff/memberships">See members</TextLink>}>Members</SectionTitle>
      <p className="text-[32px] font-bold leading-none tabular-nums text-ink">{summary.activeMembers}</p>
      <p className="mt-1 text-[14px] text-muted">{summary.activeMembers === 1 ? "active member" : "active members"}</p>
      <div className="mt-4 flex items-baseline justify-between gap-3 border-t border-line pt-3">
        <span className="text-[14px] text-muted">Monthly recurring</span>
        <span className="text-[15px] font-semibold tabular-nums text-ink">{formatMoney(summary.mrrCents, summary.currency)}</span>
      </div>
    </Card>
  );
}
