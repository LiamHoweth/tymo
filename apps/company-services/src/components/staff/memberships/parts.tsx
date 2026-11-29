import Form from "next/form";
import Link from "next/link";
import type { MembershipListItem, MembershipPage } from "@tymo/shared/payments";
import { cn } from "@tymo/shared/cn";
import { Button, PillLink, StatusTag } from "@tymo/ui";
import { SearchIcon } from "../icons";
import { statusTagTone } from "../payments/model";
import { MEMBER_TABS, membershipQuery, type MemberTab } from "./model";

export function MemberStatus({ item, className }: { item: Pick<MembershipListItem, "statusLabel" | "statusTone">; className?: string }) {
  return (
    <StatusTag tone={statusTagTone(item.statusTone)} className={className}>
      {item.statusLabel}
    </StatusTag>
  );
}

/** Renewal or end date in words for a list row. */
function whenLine(item: MembershipListItem): string | null {
  if (item.cancelAtPeriodEnd && item.endsLocal) return `Ends ${item.endsLocal}`;
  if (item.renewsLocal) return `Renews ${item.renewsLocal}`;
  if (item.endsLocal) return `Ended ${item.endsLocal}`;
  return null;
}

/** Status tabs with counts, kept in the URL (?status=) with the search. */
export function MemberTabs({ current, counts, q }: { current: MemberTab; counts: MembershipPage["counts"]; q?: string }) {
  return (
    <nav aria-label="Member status" className="-mx-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0">
      <ul className="flex w-max gap-2">
        {MEMBER_TABS.map((tab) => {
          const count = tab.value === "all" ? null : counts[tab.value];
          const selected = tab.value === current;
          return (
            <li key={tab.value}>
              <PillLink href={`/staff/memberships${membershipQuery({ status: tab.value, q })}`} selected={selected} scroll={false} className="gap-2 whitespace-nowrap">
                {tab.label}
                {count !== null ? (
                  <span className={cn("tabular-nums", selected ? "text-white/75" : "text-muted")}>
                    {count}
                  </span>
                ) : null}
              </PillLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Name or email search as a GET form; the current tab rides along. */
export function MemberSearchForm({ q, status }: { q?: string; status: MemberTab }) {
  return (
    <Form action="/staff/memberships" role="search" aria-label="Search members" className="flex items-end gap-2">
      {status !== "all" ? <input type="hidden" name="status" value={status} /> : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <label htmlFor="member-search" className="sr-only">
          Search members
        </label>
        <input
          id="member-search"
          name="q"
          type="search"
          enterKeyHint="search"
          autoComplete="off"
          maxLength={100}
          defaultValue={q ?? ""}
          placeholder="Search by name or email"
          className="h-12 w-full rounded-full border-[1.5px] border-line bg-white px-5 text-[16px] text-text outline-none placeholder:text-muted/70 focus:border-brand focus:shadow-[0_0_0_4px_color-mix(in_oklab,var(--brand)_14%,transparent)]"
        />
      </div>
      <Button type="submit" variant="ink" className="shrink-0 px-5">
        <SearchIcon className="h-4 w-4" />
        <span className="sr-only sm:not-sr-only">Search</span>
      </Button>
    </Form>
  );
}

/** Members: cards on phones, a table from lg up. Every row opens the member. */
export function MembershipTable({ items }: { items: MembershipListItem[] }) {
  return (
    <>
      <ul className="divide-y divide-line lg:hidden">
        {items.map((m) => {
          const when = whenLine(m);
          return (
            <li key={m.id}>
              <Link href={`/staff/memberships/${m.id}`} className="block px-4 py-3.5 hover:bg-paper/60 sm:px-5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-[15px] font-semibold text-ink">{m.memberName}</p>
                    <p className="truncate text-[13.5px] text-muted">{m.memberEmail}</p>
                  </div>
                  <MemberStatus item={m} />
                </div>
                <p className="mt-1.5 text-[13.5px] text-text">
                  {m.planName} <span className="tabular-nums text-muted">· {m.priceLabel}</span>
                </p>
                {when ? <p className="text-[13.5px] text-muted">{when}</p> : null}
              </Link>
            </li>
          );
        })}
      </ul>

      <table className="hidden w-full text-left lg:table">
        <thead>
          <tr className="border-b border-line text-[12.5px] font-semibold uppercase tracking-[0.06em] text-muted">
            <th scope="col" className="py-3 pl-5 pr-3 font-semibold">
              Member
            </th>
            <th scope="col" className="px-3 py-3 font-semibold">
              Plan
            </th>
            <th scope="col" className="px-3 py-3 font-semibold">
              Status
            </th>
            <th scope="col" className="px-3 py-3 font-semibold">
              Renews or ends
            </th>
            <th scope="col" className="py-3 pl-3 pr-5 font-semibold">
              Since
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {items.map((m) => (
            <tr key={m.id} className="relative align-top hover:bg-paper/60">
              <td className="max-w-[18rem] py-3.5 pl-5 pr-3">
                <Link
                  href={`/staff/memberships/${m.id}`}
                  className="block truncate text-[15px] font-semibold text-ink after:absolute after:inset-0 after:content-['']"
                >
                  {m.memberName}
                </Link>
                <p className="truncate text-[13.5px] text-muted">{m.memberEmail}</p>
              </td>
              <td className="px-3 py-3.5">
                <p className="text-[14.5px] text-text">{m.planName}</p>
                <p className="text-[13.5px] tabular-nums text-muted">{m.priceLabel}</p>
              </td>
              <td className="px-3 py-3.5">
                <MemberStatus item={m} />
              </td>
              <td className="whitespace-nowrap px-3 py-3.5 text-[14px] text-text">{whenLine(m) ?? <span className="text-muted">None</span>}</td>
              <td className="whitespace-nowrap py-3.5 pl-3 pr-5 text-[14px] text-muted">{m.startedLocal}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
