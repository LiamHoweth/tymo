/**
 * Pure helpers for the staff members pages: list filters from the URL and
 * the plan form's validation. The engine validates again; these give the
 * owner field-level messages before anything is sent.
 */
import type { BillingInterval, MembershipFilters, MembershipStatus, PlanInput } from "@tymo/shared/payments";
import { currencyExponent, formatMoney, intervalLabel, minimumChargeMinor, toMinorUnits } from "@tymo/shared/money";
import { readParam, type SearchParamsInput } from "../payments/model";

export type MemberTab = NonNullable<MembershipFilters["status"]>;

/** Tab words match the status words on each membership. */
export const MEMBER_TABS: { value: MemberTab; label: string }[] = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "past_due", label: "Payment failed" },
  { value: "canceled", label: "Cancelled" },
  { value: "pending", label: "Waiting for payment" },
];

export function parseMembershipFilters(sp: SearchParamsInput): { q?: string; status: MemberTab; page: number } {
  const q = readParam(sp, "q")?.replace(/\s+/g, " ").slice(0, 100);
  const status = readParam(sp, "status");
  const pageRaw = readParam(sp, "page");
  const page = pageRaw && /^\d{1,5}$/.test(pageRaw) && Number(pageRaw) >= 1 ? Number(pageRaw) : 1;
  return {
    ...(q ? { q } : {}),
    status: MEMBER_TABS.some((t) => t.value === status) ? (status as MemberTab) : "all",
    page,
  };
}

/** "?status=past_due&q=sam" (or "") for links that keep the current view. */
export function membershipQuery(filters: { q?: string; status?: MemberTab }, page?: number | null): string {
  const p = new URLSearchParams();
  if (filters.status && filters.status !== "all") p.set("status", filters.status);
  if (filters.q) p.set("q", filters.q);
  if (page && page > 1) p.set("page", String(page));
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** Memberships an owner can still cancel (the engine decides for sure). */
export function isCancellable(status: MembershipStatus): boolean {
  return status === "active" || status === "trialing" || status === "past_due" || status === "unpaid" || status === "paused";
}

// -------------------------------------------------------------- plan form

export const INTERVALS: { value: BillingInterval; label: string; max: number }[] = [
  { value: "week", label: "Week", max: 52 },
  { value: "month", label: "Month", max: 12 },
  { value: "year", label: "Year", max: 1 },
];

const MAX_PRICE_MINOR = 99_999_999;

export type PlanField = "name" | "description" | "price" | "interval" | "intervalCount";

/** What the plan form's action returns (useActionState state). */
export type PlanFormState = { ok: boolean; message: string; fieldErrors?: Partial<Record<PlanField, string>> } | null;

export type PlanFormParse =
  | { ok: true; input: PlanInput }
  | { ok: false; message: string; fieldErrors: Partial<Record<PlanField, string>> };

function exampleAmount(currency: string): string {
  const exp = currencyExponent(currency);
  return exp === 0 ? "5000" : exp === 3 ? "49.500" : "49.00";
}

/** Validates the plan form's raw text. Prices are parsed with toMinorUnits, never floats. */
export function parsePlanForm(
  fields: { name?: string; description?: string; price?: string; interval?: string; intervalCount?: string },
  currency: string,
): PlanFormParse {
  const errors: Partial<Record<PlanField, string>> = {};
  const name = (fields.name ?? "").trim().replace(/\s+/g, " ");
  const description = (fields.description ?? "").trim();
  const interval = INTERVALS.find((i) => i.value === fields.interval);
  const countText = (fields.intervalCount ?? "1").trim() || "1";

  if (!name) errors.name = "Add a plan name, like Adult monthly.";
  else if (name.length > 80) errors.name = "Keep the name under 80 characters.";

  if (description.length > 500) errors.description = "Keep the description under 500 characters.";

  const priceText = (fields.price ?? "").trim();
  const priceCents = priceText ? toMinorUnits(priceText, currency) : null;
  const minimum = minimumChargeMinor(currency);
  if (!priceText) errors.price = `Enter a price, like ${exampleAmount(currency)}.`;
  else if (priceCents === null) errors.price = `Enter a price like ${exampleAmount(currency)}.`;
  else if (priceCents < minimum) errors.price = `The lowest price Stripe can charge is ${formatMoney(minimum, currency)}.`;
  else if (priceCents > MAX_PRICE_MINOR) errors.price = "Enter a lower price.";

  if (!interval) errors.interval = "Choose how often it renews.";

  const count = /^\d{1,3}$/.test(countText) ? Number(countText) : NaN;
  if (interval && (!Number.isInteger(count) || count < 1 || count > interval.max)) {
    errors.intervalCount =
      interval.max === 1 ? "Yearly plans renew every year." : `Enter a number from 1 to ${interval.max}.`;
  }

  const keys = Object.keys(errors);
  if (keys.length > 0 || !interval || priceCents === null) {
    return {
      ok: false,
      message: keys.length === 1 ? "Check the highlighted field." : "Check the highlighted fields.",
      fieldErrors: errors,
    };
  }
  return {
    ok: true,
    input: { name, description: description || null, priceCents, interval: interval.value, intervalCount: count },
  };
}

/** Live preview under the price field: "$49.00/month", "$120.00 every 3 months". Null until it parses. */
export function planPricePreview(priceText: string, currency: string, interval: string, intervalCount: string): string | null {
  const cents = toMinorUnits(priceText, currency);
  const known = INTERVALS.find((i) => i.value === interval);
  const count = Number(intervalCount || "1");
  if (cents === null || cents <= 0 || !known || !Number.isInteger(count) || count < 1) return null;
  const every = intervalLabel(known.value, count);
  return `${formatMoney(cents, currency)}${every.startsWith("/") ? every : ` ${every}`}`;
}
