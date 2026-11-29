import Link from "next/link";
import type { ReactNode } from "react";
import type { DisputeListItem, PayoutListItem, TransactionListItem } from "@tymo/shared/payments";
import { formatMoney } from "@tymo/shared/money";
import { cn } from "@tymo/shared/cn";
import { ButtonLink, StatusTag, buttonClass } from "@tymo/ui";
import { Card, PageHeader } from "../Page";
import { ChevronLeft, ChevronRight, ExternalIcon } from "../icons";
import { minusMoney, statusTagTone, type PageSummary } from "./model";

/** Shown on every payments page while the facility runs on fake payments. */
export function DemoBadge({ className }: { className?: string }) {
  return (
    <p
      className={cn(
        "inline-flex items-center gap-2 rounded-full border border-dashed border-[#d9a54a] bg-warn-soft px-3.5 py-1.5 text-[13px] font-semibold text-[#6b4108]",
        className,
      )}
    >
      <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-warn" />
      Demo payments. No real money moves.
    </p>
  );
}

/** Staff who open an owner-only payments page. Polite, with a way forward. */
export function OwnerOnlyState({ title }: { title: string }) {
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader title={[{ text: title }]} />
      <Card className="px-5 py-8 text-center sm:px-8">
        <h2 className="text-[19px] font-bold tracking-[-0.01em] text-ink">Payments are for the owner.</h2>
        <p className="mx-auto mt-2 max-w-sm text-[15px] leading-snug text-muted">
          Revenue, refunds and payouts are owner-only. You can still check members and cancel a booking with a full refund.
        </p>
        <div className="mt-6 flex flex-col justify-center gap-2 sm:flex-row">
          <ButtonLink href="/staff/memberships" variant="ink">
            Go to Members
          </ButtonLink>
          <ButtonLink href="/staff" variant="ghost">
            Go to Approvals
          </ButtonLink>
        </div>
      </Card>
    </div>
  );
}

/** Opens Stripe (or a receipt) in a new tab, and says so to screen readers. */
export function ExternalLink({
  href,
  children,
  variant = "ghost",
  className,
}: {
  href: string;
  children: ReactNode;
  variant?: "ghost" | "ghostDark" | "ink" | "quiet";
  className?: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={
        variant === "quiet"
          ? cn("inline-flex min-h-11 items-center gap-1.5 text-[14px] font-semibold text-brand underline-offset-4 hover:underline", className)
          : buttonClass({ variant, size: "sm" }, cn("min-h-11 px-4", className))
      }
    >
      {children}
      <ExternalIcon className="h-4 w-4" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** Plain text link inside cards ("See all", "All payouts"). */
export function TextLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <Link
      href={href}
      className={cn("inline-flex min-h-11 items-center gap-0.5 text-[14px] font-semibold text-brand underline-offset-4 hover:underline", className)}
    >
      {children}
    </Link>
  );
}

export function TxStatus({ item, className }: { item: Pick<TransactionListItem, "statusLabel" | "statusTone">; className?: string }) {
  return (
    <StatusTag tone={statusTagTone(item.statusTone)} className={className}>
      {item.statusLabel}
    </StatusTag>
  );
}

function primaryLine(item: TransactionListItem): string {
  return item.customerName ?? item.customerEmail ?? item.description;
}

function Amount({ item, align = "right" }: { item: TransactionListItem; align?: "right" | "left" }) {
  return (
    <span className={cn("flex flex-col", align === "right" ? "items-end text-right" : "items-start")}>
      <span className="text-[15px] font-semibold tabular-nums text-ink">{formatMoney(item.amountCents, item.currency)}</span>
      {item.amountRefundedCents > 0 ? (
        <span className="text-[13px] tabular-nums text-muted">{minusMoney(item.amountRefundedCents, item.currency)} refunded</span>
      ) : null}
    </span>
  );
}

/**
 * The ledger: cards on phones, a table from lg up. Rows open the payment
 * when `linkable` (owners); staff see the same rows without links.
 */
export function TransactionTable({ items, linkable = true }: { items: TransactionListItem[]; linkable?: boolean }) {
  return (
    <>
      <ul className="divide-y divide-line lg:hidden">
        {items.map((item) => {
          const body = (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-[15px] font-semibold text-ink">{primaryLine(item)}</p>
                  <p className="truncate text-[13.5px] text-muted">{item.description}</p>
                </div>
                <Amount item={item} />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-muted">
                <TxStatus item={item} />
                <span>{item.occurredLocal}</span>
                {item.cardLabel ? <span>{item.cardLabel}</span> : null}
              </div>
            </>
          );
          return (
            <li key={item.id}>
              {linkable ? (
                <Link href={`/staff/payments/transactions/${item.id}`} className="block px-4 py-3.5 hover:bg-paper/60 sm:px-5">
                  {body}
                </Link>
              ) : (
                <div className="px-4 py-3.5 sm:px-5">{body}</div>
              )}
            </li>
          );
        })}
      </ul>

      <table className="hidden w-full text-left lg:table">
        <thead>
          <tr className="border-b border-line text-[12.5px] font-semibold uppercase tracking-[0.06em] text-muted">
            <th scope="col" className="py-3 pl-5 pr-3 font-semibold">
              Date
            </th>
            <th scope="col" className="px-3 py-3 font-semibold">
              Payment
            </th>
            <th scope="col" className="px-3 py-3 font-semibold">
              Status
            </th>
            <th scope="col" className="px-3 py-3 font-semibold">
              Card
            </th>
            <th scope="col" className="py-3 pl-3 pr-5 text-right font-semibold">
              Amount
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {items.map((item) => (
            <tr key={item.id} className={cn("relative align-top", linkable && "hover:bg-paper/60")}>
              <td className="whitespace-nowrap py-3.5 pl-5 pr-3 text-[14px] tabular-nums text-muted">{item.occurredLocal}</td>
              <td className="max-w-[22rem] px-3 py-3.5">
                {linkable ? (
                  <Link
                    href={`/staff/payments/transactions/${item.id}`}
                    className="block truncate text-[15px] font-semibold text-ink after:absolute after:inset-0 after:content-['']"
                  >
                    {primaryLine(item)}
                  </Link>
                ) : (
                  <p className="truncate text-[15px] font-semibold text-ink">{primaryLine(item)}</p>
                )}
                <p className="truncate text-[13.5px] text-muted">{item.description}</p>
              </td>
              <td className="px-3 py-3.5">
                <TxStatus item={item} />
              </td>
              <td className="whitespace-nowrap px-3 py-3.5 text-[14px] text-muted">{item.cardLabel ?? "No card"}</td>
              <td className="py-3.5 pl-3 pr-5">
                <Amount item={item} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** Short list inside overview cards (failed payments). Same on every width. */
export function TransactionMiniList({ items }: { items: TransactionListItem[] }) {
  return (
    <ul className="divide-y divide-line">
      {items.map((item) => (
        <li key={item.id}>
          <Link href={`/staff/payments/transactions/${item.id}`} className="flex items-start justify-between gap-3 px-4 py-3 hover:bg-paper/60 sm:px-5">
            <span className="min-w-0">
              <span className="block truncate text-[15px] font-semibold text-ink">{primaryLine(item)}</span>
              <span className="block truncate text-[13.5px] text-muted">{item.description}</span>
              <span className="mt-1.5 flex flex-wrap items-center gap-2 text-[13px] text-muted">
                <TxStatus item={item} />
                {item.occurredLocal}
              </span>
            </span>
            <Amount item={item} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** One dispute with its deadline and the way to answer it. */
export function DisputeRow({
  dispute,
  stripeUrl,
  showPaymentLink = true,
}: {
  dispute: DisputeListItem;
  /** Facility's Stripe Dashboard; disputes are answered there. */
  stripeUrl: string | null;
  showPaymentLink?: boolean;
}) {
  return (
    <li className="py-3.5 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[15px] font-semibold text-ink">
            <span className="tabular-nums">{formatMoney(dispute.amountCents, dispute.currency)}</span>
            {dispute.customerName ? <span className="font-normal text-muted"> · {dispute.customerName}</span> : null}
          </p>
          <p className="text-[13.5px] text-muted">
            {dispute.reasonLabel} · Opened {dispute.openedLocal}
          </p>
          {dispute.evidenceDueLocal ? (
            <p className={cn("mt-1 text-[14px]", dispute.needsResponse ? "font-semibold text-danger" : "text-muted")}>
              Evidence due {dispute.evidenceDueLocal}
            </p>
          ) : null}
        </div>
        <StatusTag tone={statusTagTone(dispute.statusTone)}>{dispute.statusLabel}</StatusTag>
      </div>
      {stripeUrl || (showPaymentLink && dispute.transactionId) ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1">
          {stripeUrl ? (
            <ExternalLink href={stripeUrl} variant={dispute.needsResponse ? "ink" : "ghost"}>
              {dispute.needsResponse ? "Respond in Stripe" : "View in Stripe"}
            </ExternalLink>
          ) : null}
          {showPaymentLink && dispute.transactionId ? (
            <TextLink href={`/staff/payments/transactions/${dispute.transactionId}`}>View payment</TextLink>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** One payout: amount, status in words, when it lands, and why it failed. */
export function PayoutRow({ payout }: { payout: PayoutListItem }) {
  const arrival =
    payout.arrivalLocal === null
      ? null
      : payout.statusTone === "good"
        ? `Arrived ${payout.arrivalLocal}`
        : payout.statusTone === "bad"
          ? null
          : `Expected ${payout.arrivalLocal}`;
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[15px] font-semibold tabular-nums text-ink">{formatMoney(payout.amountCents, payout.currency)}</p>
          <p className="text-[13.5px] text-muted">
            {arrival ? `${arrival} · ` : ""}Sent {payout.createdLocal}
          </p>
        </div>
        <StatusTag tone={statusTagTone(payout.statusTone)}>{payout.statusLabel}</StatusTag>
      </div>
      {payout.failureMessage ? (
        <p role="note" className="mt-2 rounded-xl bg-[#fdf2f3] px-3 py-2 text-[13.5px] leading-snug text-danger">
          {payout.failureMessage}
        </p>
      ) : null}
    </li>
  );
}

/** "26 to 50 of 132" with Previous / Next links that keep the filters. */
export function Pager({ summary, hrefFor, noun }: { summary: PageSummary; hrefFor: (page: number) => string; noun: string }) {
  if (summary.total === 0) return null;
  const linkClass = buttonClass({ variant: "ghost", size: "sm" }, "min-h-11 px-4");
  const offClass = cn(linkClass, "pointer-events-none opacity-45");
  return (
    <nav
      aria-label="Pages"
      className="flex flex-col gap-3 border-t border-line px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5"
    >
      <p className="text-[13.5px] tabular-nums text-muted">
        {summary.pages === 1
          ? `${summary.total} ${noun}${summary.total === 1 ? "" : "s"}`
          : `${summary.first} to ${summary.last} of ${summary.total} ${noun}s`}
      </p>
      {summary.pages > 1 ? (
        <div className="flex gap-2">
          {summary.hasPrev ? (
            <Link href={hrefFor(summary.page - 1)} className={linkClass}>
              <ChevronLeft className="h-4 w-4" />
              Previous
            </Link>
          ) : (
            <span aria-disabled="true" className={offClass}>
              <ChevronLeft className="h-4 w-4" />
              Previous
            </span>
          )}
          {summary.hasNext ? (
            <Link href={hrefFor(summary.page + 1)} className={linkClass}>
              Next
              <ChevronRight className="h-4 w-4" />
            </Link>
          ) : (
            <span aria-disabled="true" className={offClass}>
              Next
              <ChevronRight className="h-4 w-4" />
            </span>
          )}
        </div>
      ) : null}
    </nav>
  );
}
