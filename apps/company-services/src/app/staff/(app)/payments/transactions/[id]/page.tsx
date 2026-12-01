import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { TransactionDetail } from "@tymo/shared/payments";
import { formatMoney } from "@tymo/shared/money";
import { requireStaff } from "@tymo/platform/auth/remote";
import { can } from "@tymo/platform/auth/permissions";
import { getTransaction } from "@tymo/company/remote/finance";
import { ButtonLink, Notice, StatusTag } from "@tymo/ui";
import { Card, DetailRow, PageHeader, SectionTitle } from "@/components/staff/Page";
import { firstName } from "@/components/staff/format";
import { DisputeRow, ExternalLink, OwnerOnlyState, TxStatus } from "@/components/staff/payments/parts";
import { RefundPanel } from "@/components/staff/payments/RefundPanel";
import { currencyCode, minusMoney, statusTagTone } from "@/components/staff/payments/model";
import { refundAction } from "../../actions";

export const metadata: Metadata = { title: "Payment" };

function NotYet() {
  return <span className="text-muted">Not reported yet</span>;
}

/** Where this payment came from, as a link back into the staff app. */
function sourceLink(tx: TransactionDetail): { href: string; label: string } | null {
  if (tx.bookingId) return { href: `/staff/bookings/${tx.bookingId}`, label: "Open booking" };
  if (tx.membershipId) return { href: `/staff/memberships/${tx.membershipId}`, label: "Open membership" };
  return null;
}

export default async function TransactionPage(props: PageProps<"/staff/payments/transactions/[id]">) {
  const session = await requireStaff();
  if (!can(session.role, "finance.view")) return <OwnerOnlyState title="Payment" />;

  const { id } = await props.params;
  if (!id || id.length > 100) notFound();
  const tx = await getTransaction(session, id);
  if (!tx) notFound();

  const cur = tx.currency;
  const who = tx.customerName ?? tx.customerEmail ?? "Customer";
  const source = sourceLink(tx);
  const refundable = tx.canRefund && tx.refundableCents > 0;

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        back={{ href: "/staff/payments/transactions", label: "Transactions" }}
        kicker={
          <span className="flex flex-wrap items-center gap-2">
            <TxStatus item={tx} />
            <span>{tx.kind === "booking" ? "Booking payment" : "Membership payment"}</span>
          </span>
        }
        title={[{ text: formatMoney(tx.amountCents, cur) }]}
        sub={
          <>
            <span className="font-semibold text-ink">{who}</span> · {tx.occurredLocal}
          </>
        }
      />

      {tx.failureMessage ? (
        <Notice tone="danger" title="This payment didn't go through." className="mb-4">
          {tx.failureMessage}
        </Notice>
      ) : null}

      {/* Phones: one column, money first, then the refund. Desktop: refund and
          links in a sticky right column. */}
      <div className="flex flex-col gap-4 lg:grid lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start lg:gap-6">
        <div className="contents lg:sticky lg:top-20 lg:col-start-2 lg:row-start-1 lg:flex lg:flex-col lg:gap-4">
          {refundable ? (
            <div className="order-2 lg:order-none">
              <RefundPanel
                transactionId={tx.id}
                refundableCents={tx.refundableCents}
                currency={cur}
                cardLabel={tx.cardLabel}
                customerFirstName={tx.customerName ? firstName(tx.customerName) : null}
                refundAction={refundAction}
              />
            </div>
          ) : tx.refundNote ? (
            <Card className="order-2 p-4 sm:p-5 lg:order-none">
              <SectionTitle>Refunds</SectionTitle>
              <p className="text-[14.5px] leading-snug text-muted">{tx.refundNote}</p>
              {tx.bookingId ? (
                <ButtonLink href={`/staff/bookings/${tx.bookingId}`} variant="ghost" size="sm" className="mt-3 min-h-11 px-4">
                  Open booking
                </ButtonLink>
              ) : null}
            </Card>
          ) : null}

          {source || tx.receiptUrl || tx.stripeDashboardUrl ? (
            <Card className="order-6 flex flex-col gap-2 p-4 sm:p-5 lg:order-none">
              <h2 className="sr-only">Links</h2>
              {source ? (
                <ButtonLink href={source.href} variant="ghost" size="sm" className="min-h-11 justify-start px-4">
                  {source.label}
                </ButtonLink>
              ) : null}
              {tx.receiptUrl ? (
                <ExternalLink href={tx.receiptUrl} className="justify-start">
                  View receipt
                </ExternalLink>
              ) : null}
              {tx.stripeDashboardUrl ? (
                <ExternalLink href={tx.stripeDashboardUrl} className="justify-start">
                  Open in Stripe Dashboard
                </ExternalLink>
              ) : null}
            </Card>
          ) : null}
        </div>

        <div className="contents lg:col-start-1 lg:row-start-1 lg:flex lg:flex-col lg:gap-4">
          <Card className="order-1 px-4 pb-2 pt-4 sm:px-5 sm:pt-5 lg:order-none">
            <SectionTitle>Breakdown</SectionTitle>
            <dl className="divide-y divide-line">
              <DetailRow label="Amount">
                <span className="font-semibold tabular-nums">{formatMoney(tx.amountCents, cur)}</span>
              </DetailRow>
              <DetailRow label="Refunded">
                {tx.amountRefundedCents > 0 ? (
                  <span className="tabular-nums">{minusMoney(tx.amountRefundedCents, cur)}</span>
                ) : (
                  <span className="text-muted">Nothing refunded</span>
                )}
              </DetailRow>
              <DetailRow label="Tymo fee">
                {tx.applicationFeeCents === null ? (
                  <span className="text-muted">None</span>
                ) : (
                  <span className="tabular-nums">
                    {minusMoney(tx.applicationFeeCents, cur)}
                    {tx.applicationFeeRefundedCents > 0 ? (
                      <span className="text-muted"> · {formatMoney(tx.applicationFeeRefundedCents, cur)} returned with refunds</span>
                    ) : null}
                  </span>
                )}
              </DetailRow>
              <DetailRow label="Stripe fee">
                {tx.stripeFeeCents === null ? <NotYet /> : <span className="tabular-nums">{minusMoney(tx.stripeFeeCents, cur)}</span>}
              </DetailRow>
              <DetailRow label="Net">
                {tx.netCents === null ? <NotYet /> : <span className="font-semibold tabular-nums">{formatMoney(tx.netCents, cur)}</span>}
              </DetailRow>
              <DetailRow label="Settles in">{tx.settlementCurrency ? currencyCode(tx.settlementCurrency) : <NotYet />}</DetailRow>
            </dl>
          </Card>

          <Card className="order-3 px-4 pb-2 pt-4 sm:px-5 sm:pt-5 lg:order-none">
            <SectionTitle>Payment</SectionTitle>
            <dl className="divide-y divide-line">
              <DetailRow label="For">{tx.description}</DetailRow>
              <DetailRow label="Customer">
                {tx.customerName ?? "No name"}
                {tx.customerEmail ? (
                  <a href={`mailto:${tx.customerEmail}`} className="block break-all text-[14px] text-brand underline-offset-4 hover:underline">
                    {tx.customerEmail}
                  </a>
                ) : null}
              </DetailRow>
              <DetailRow label="Card">{tx.cardLabel ?? <span className="text-muted">No card on file</span>}</DetailRow>
              <DetailRow label="Date">{tx.occurredLocal}</DetailRow>
              {tx.disputeStatus ? <DetailRow label="Dispute">{tx.disputeStatus}</DetailRow> : null}
              {tx.stripePaymentIntentId ? (
                <DetailRow label="Stripe ID">
                  <span className="break-all font-mono text-[13.5px]">{tx.stripePaymentIntentId}</span>
                </DetailRow>
              ) : null}
            </dl>
          </Card>

          <Card className="order-4 p-4 sm:p-5 lg:order-none">
            <SectionTitle aside={tx.refunds.length > 0 ? `${tx.refunds.length}` : undefined}>Refunds</SectionTitle>
            {tx.refunds.length === 0 ? (
              <p className="text-[14.5px] text-muted">No refunds on this payment.</p>
            ) : (
              <ul className="divide-y divide-line">
                {tx.refunds.map((r) => (
                  <li key={r.id} className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <p className="text-[15px] font-semibold tabular-nums text-ink">{formatMoney(r.amountCents, r.currency)}</p>
                      <p className="text-[13.5px] text-muted">
                        {r.occurredLocal} · {r.byName ? `by ${r.byName}` : "in Stripe"}
                      </p>
                      {r.reason ? <p className="mt-1 text-[14px] leading-snug text-text">&ldquo;{r.reason}&rdquo;</p> : null}
                    </div>
                    <StatusTag tone={statusTagTone(r.statusTone)}>{r.statusLabel}</StatusTag>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          {tx.disputes.length > 0 ? (
            <Card className="order-5 p-4 sm:p-5 lg:order-none">
              <SectionTitle>Disputes</SectionTitle>
              <ul className="divide-y divide-line">
                {tx.disputes.map((d) => (
                  <DisputeRow key={d.id} dispute={d} stripeUrl={tx.stripeDashboardUrl} showPaymentLink={false} />
                ))}
              </ul>
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}
