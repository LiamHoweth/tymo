/**
 * Pure helpers for the staff payments pages: reading filters from the URL,
 * building links that keep them, and small display rules. No server-only
 * imports, so pages, client components, the export route and tests share them.
 */
import { DateTime } from "luxon";
import type { FinancePeriodPreset, Tone, TransactionFilters } from "@tymo/shared/payments";
import { currencyExponent, formatMoney, toMinorUnits } from "@tymo/shared/money";

/** A page's awaited searchParams, or a route handler's URLSearchParams. */
export type SearchParamsInput = Record<string, string | string[] | undefined> | URLSearchParams;

/** First value of a search param, trimmed; undefined when missing or blank. */
export function readParam(sp: SearchParamsInput, key: string): string | undefined {
  const raw = sp instanceof URLSearchParams ? sp.get(key) ?? undefined : sp[key];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : undefined;
}

// ------------------------------------------------------------------ period

export type PeriodValue = Exclude<FinancePeriodPreset, "custom">;

export const PERIODS: { value: PeriodValue; label: string }[] = [
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "last_30_days", label: "Last 30 days" },
  { value: "this_year", label: "This year" },
];

/** ?period= from the overview URL; anything unknown reads as this month. */
export function parsePeriod(sp: SearchParamsInput): PeriodValue {
  const value = readParam(sp, "period");
  return PERIODS.some((p) => p.value === value) ? (value as PeriodValue) : "this_month";
}

export function periodHref(value: PeriodValue): string {
  return value === "this_month" ? "/staff/payments" : `/staff/payments?period=${value}`;
}

// ---------------------------------------------------------- transactions

export type TransactionKind = NonNullable<TransactionFilters["kind"]>;
export type TransactionStatus = NonNullable<TransactionFilters["status"]>;

export const KIND_OPTIONS: { value: TransactionKind; label: string }[] = [
  { value: "booking", label: "Bookings" },
  { value: "membership", label: "Memberships" },
];

/** Filter words match the status words the ledger shows on each payment. */
export const STATUS_OPTIONS: { value: TransactionStatus; label: string }[] = [
  { value: "succeeded", label: "Paid" },
  { value: "authorized", label: "Held" },
  { value: "pending", label: "Pending" },
  { value: "failed", label: "Failed" },
  { value: "canceled", label: "Released" },
  { value: "refunded", label: "Refunded" },
  { value: "disputed", label: "Disputed" },
];

const MAX_QUERY = 100;
const MAX_PAGE = 10_000;

/** A real calendar date written YYYY-MM-DD. */
export function isIsoDate(value: string | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return DateTime.fromISO(value).isValid;
}

function positiveInt(value: string | undefined, fallback: number, max: number): number {
  if (!value || !/^\d{1,6}$/.test(value)) return fallback;
  const n = Number(value);
  return n >= 1 ? Math.min(n, max) : fallback;
}

/**
 * Ledger filters from the URL. Unknown values are dropped rather than
 * rejected, so an old or hand-edited link still opens the list. Dates
 * given backwards are swapped.
 */
export function parseTransactionFilters(sp: SearchParamsInput): TransactionFilters & { page: number } {
  const q = readParam(sp, "q")?.replace(/\s+/g, " ").slice(0, MAX_QUERY);
  const kind = readParam(sp, "kind");
  const status = readParam(sp, "status");
  let from = readParam(sp, "from");
  let to = readParam(sp, "to");
  if (!isIsoDate(from)) from = undefined;
  if (!isIsoDate(to)) to = undefined;
  if (from && to && from > to) [from, to] = [to, from];

  const filters: TransactionFilters & { page: number } = { page: positiveInt(readParam(sp, "page"), 1, MAX_PAGE) };
  if (q) filters.q = q;
  if (KIND_OPTIONS.some((o) => o.value === kind)) filters.kind = kind as TransactionKind;
  if (STATUS_OPTIONS.some((o) => o.value === status)) filters.status = status as TransactionStatus;
  if (from) filters.from = from;
  if (to) filters.to = to;
  return filters;
}

/** "?q=jordan&status=failed" (or "") for links that keep the current filters. Page 1 is left out. */
export function transactionQuery(filters: TransactionFilters, page?: number | null): string {
  const p = new URLSearchParams();
  if (filters.q) p.set("q", filters.q);
  if (filters.kind) p.set("kind", filters.kind);
  if (filters.status) p.set("status", filters.status);
  if (filters.from) p.set("from", filters.from);
  if (filters.to) p.set("to", filters.to);
  if (page && page > 1) p.set("page", String(page));
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** Filters a person set (search counts too); page doesn't. */
export function activeFilterCount(filters: TransactionFilters): number {
  return [filters.q, filters.kind, filters.status, filters.from, filters.to].filter(Boolean).length;
}

export interface PageSummary {
  first: number;
  last: number;
  total: number;
  pages: number;
  page: number;
  hasPrev: boolean;
  hasNext: boolean;
}

/** "26 to 50 of 132" numbers for a 1-based page. */
export function pageSummary(page: number, pageSize: number, total: number): PageSummary {
  const size = Math.max(1, pageSize);
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(1, page), pages);
  const first = total === 0 ? 0 : (current - 1) * size + 1;
  const last = Math.min(total, current * size);
  return { first, last, total, pages, page: current, hasPrev: current > 1, hasNext: current < pages };
}

// ---------------------------------------------------------------- display

/** Engine tones to StatusTag tones. The words always come from the engine. */
export function statusTagTone(tone: Tone): "ok" | "warn" | "danger" | "neutral" {
  switch (tone) {
    case "good":
      return "ok";
    case "waiting":
      return "warn";
    case "bad":
      return "danger";
    default:
      return "neutral";
  }
}

/** ISO instant in the facility zone: "Nov 28, 4:05 PM", with the year when it isn't this year. */
export function formatInstant(iso: string | null | undefined, zone: string, now: Date = new Date()): string | null {
  if (!iso) return null;
  const at = DateTime.fromISO(iso, { zone: "utc" }).setZone(zone);
  if (!at.isValid) return null;
  const sameYear = at.year === DateTime.fromJSDate(now).setZone(zone).year;
  return at.toFormat(sameYear ? "LLL d, h:mm a" : "LLL d, yyyy, h:mm a");
}

/** "Nov 1 to Nov 28" for a period's local dates; "Jan 1, 2025 to Jan 31, 2025" outside this year. Null if unreadable. */
export function periodRange(from: string, to: string, now: Date = new Date()): string | null {
  const a = DateTime.fromISO((from ?? "").slice(0, 10));
  const b = DateTime.fromISO((to ?? "").slice(0, 10));
  if (!a.isValid || !b.isValid) return null;
  const year = DateTime.fromJSDate(now).year;
  const fmt = (d: DateTime) => d.toFormat(d.year === year ? "LLL d" : "LLL d, yyyy");
  return a.hasSame(b, "day") ? fmt(a) : `${fmt(a)} to ${fmt(b)}`;
}

/** A deduction in a breakdown: "−$12.00" with a real minus sign; zero stays "$0.00". */
export function minusMoney(minor: number, currency: string): string {
  const abs = Math.abs(minor);
  return abs === 0 ? formatMoney(0, currency) : `−${formatMoney(abs, currency)}`;
}

/** Currency code as people read it: "usd" -> "USD". */
export function currencyCode(currency: string | null | undefined): string {
  return (currency ?? "").trim().toUpperCase();
}

/**
 * Content-Disposition for a CSV download. The plain filename keeps only
 * safe characters (no quotes or line breaks can reach the header); the
 * RFC 5987 form carries the original for browsers that read it.
 */
export function contentDisposition(filename: string): string {
  const fallback = (filename || "transactions.csv").replace(/[^\w.-]+/g, "_").slice(0, 120) || "transactions.csv";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename || fallback)}`;
}

// ----------------------------------------------------------------- refund

export type RefundAmountResult =
  | { ok: true; amount: "full" | { cents: number }; cents: number }
  | { ok: false; message: string };

/** Example amount in the currency's own shape: "12.50", "1200", "1.250". */
function exampleAmount(currency: string): string {
  const exp = currencyExponent(currency);
  return exp === 0 ? "1200" : exp === 3 ? "1.250" : "12.50";
}

/**
 * Turns the refund form into what the engine takes. The engine checks the
 * amount again; this gives the person a clear message before they confirm.
 */
export function parseRefundAmount(input: {
  mode: string;
  amountText: string;
  currency: string;
  refundableCents: number;
}): RefundAmountResult {
  const { mode, amountText, currency, refundableCents } = input;
  const left = formatMoney(refundableCents, currency);
  if (refundableCents <= 0) return { ok: false, message: "Nothing is left to refund on this payment." };
  if (mode === "full") return { ok: true, amount: "full", cents: refundableCents };
  if (mode !== "partial") return { ok: false, message: "Choose a full or part refund." };

  if (!amountText.trim()) return { ok: false, message: `Enter an amount up to ${left}.` };
  const cents = toMinorUnits(amountText, currency);
  if (cents === null) return { ok: false, message: `Enter an amount like ${exampleAmount(currency)}, up to ${left}.` };
  if (cents <= 0) return { ok: false, message: `Enter an amount more than zero, up to ${left}.` };
  if (cents > refundableCents) return { ok: false, message: `That's more than the ${left} left to refund.` };
  if (cents === refundableCents) return { ok: true, amount: "full", cents };
  return { ok: true, amount: { cents }, cents };
}
