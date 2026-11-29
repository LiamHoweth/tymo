import Form from "next/form";
import Link from "next/link";
import type { TransactionFilters } from "@tymo/shared/payments";
import { Button, TextField } from "@tymo/ui";
import { SelectField } from "@tymo/ui/SelectField";
import { SearchIcon } from "../icons";
import { KIND_OPTIONS, STATUS_OPTIONS, activeFilterCount } from "./model";

/**
 * Search and filters as a plain GET form: the URL holds every filter, so it
 * works without JavaScript, Back restores it, and Export uses the same query.
 */
export function TransactionFilterForm({ filters }: { filters: TransactionFilters }) {
  const active = activeFilterCount(filters) > 0;
  return (
    <Form
      action="/staff/payments/transactions"
      role="search"
      aria-label="Search and filter payments"
      className="rounded-card border border-line bg-card p-4 sm:p-5"
    >
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.7fr)_repeat(4,minmax(0,1fr))]">
        <TextField
          className="sm:col-span-2 lg:col-span-1"
          label="Search"
          name="q"
          type="search"
          enterKeyHint="search"
          autoComplete="off"
          maxLength={100}
          defaultValue={filters.q ?? ""}
          placeholder="Name, email, last 4 or Stripe ID"
        />
        <div className="grid grid-cols-2 gap-3 sm:col-span-2 lg:contents">
          <SelectField label="Type" name="kind" defaultValue={filters.kind ?? ""}>
            <option value="">All types</option>
            {KIND_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </SelectField>
          <SelectField label="Status" name="status" defaultValue={filters.status ?? ""}>
            <option value="">Any status</option>
            {STATUS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </SelectField>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:col-span-2 lg:contents">
          <TextField label="From" name="from" type="date" defaultValue={filters.from ?? ""} />
          <TextField label="To" name="to" type="date" defaultValue={filters.to ?? ""} />
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button type="submit" variant="ink" size="sm" className="min-h-11 px-5">
          <SearchIcon className="h-4 w-4" />
          Show payments
        </Button>
        {active ? (
          <Link
            href="/staff/payments/transactions"
            className="inline-flex min-h-11 items-center text-[14px] font-semibold text-brand underline-offset-4 hover:underline"
          >
            Clear filters
          </Link>
        ) : null}
      </div>
    </Form>
  );
}
