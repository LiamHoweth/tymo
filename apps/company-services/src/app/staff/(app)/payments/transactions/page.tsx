import type { Metadata } from "next";
import { requireStaff } from "@tymo/platform/auth/remote";
import { can } from "@tymo/platform/auth/permissions";
import { listTransactions } from "@tymo/company/remote/finance";
import { buttonClass } from "@tymo/ui";
import { Card, EmptyState, PageHeader } from "@/components/staff/Page";
import { DownloadIcon } from "@/components/staff/icons";
import { OwnerOnlyState, Pager, TextLink, TransactionTable } from "@/components/staff/payments/parts";
import { TransactionFilterForm } from "@/components/staff/payments/TransactionFilterForm";
import { activeFilterCount, pageSummary, parseTransactionFilters, transactionQuery } from "@/components/staff/payments/model";

export const metadata: Metadata = { title: "Transactions" };

const PAGE_SIZE = 25;

/** The ledger: every booking and membership payment, searchable, 25 at a time. */
export default async function TransactionsPage(props: PageProps<"/staff/payments/transactions">) {
  const session = await requireStaff();
  if (!can(session.role, "finance.view")) return <OwnerOnlyState title="Transactions" />;

  const filters = parseTransactionFilters(await props.searchParams);
  const result = await listTransactions(session, { ...filters, pageSize: PAGE_SIZE });
  const summary = pageSummary(result.page, result.pageSize, result.total);
  const filtered = activeFilterCount(filters) > 0;
  const exportHref = `/staff/payments/export${transactionQuery(filters)}`;

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        back={{ href: "/staff/payments", label: "Payments" }}
        title={[{ text: "Transactions" }]}
        actions={
          // A plain link: the export route answers with a file download.
          <a href={exportHref} className={buttonClass({ variant: "ghost", size: "sm" }, "min-h-11 px-4")}>
            <DownloadIcon className="h-4 w-4" />
            Export CSV
          </a>
        }
      />

      <TransactionFilterForm filters={filters} />

      <Card className="mt-4 overflow-hidden">
        {result.items.length === 0 ? (
          <div className="p-4 sm:p-5">
            {filtered ? (
              <EmptyState
                compact
                title="No payments match these filters."
                action={<TextLink href="/staff/payments/transactions">Clear filters</TextLink>}
              >
                Try a shorter search or a wider date range.
              </EmptyState>
            ) : (
              <EmptyState compact title="No payments yet.">
                Booking and membership payments show here as soon as a card is held or charged.
              </EmptyState>
            )}
          </div>
        ) : (
          <TransactionTable items={result.items} />
        )}
        <Pager summary={summary} noun="payment" hrefFor={(page) => `/staff/payments/transactions${transactionQuery(filters, page)}`} />
      </Card>
    </div>
  );
}
