import type { DisplayLine } from "@tymo/ui";
import type { BillingInterval, PublicPlan, Tone } from "@tymo/shared/payments";
import { formatMoney, intervalLabel } from "@tymo/shared/money";
import { formatPhone } from "@tymo/shared/format";
import { phoneDigits } from "../booking/validate";

/**
 * Words and small pure helpers for the membership pages. Status, headline
 * and detail come from the engine (PublicMembershipView); this file only
 * formats plan prices, the recurring-charge consent, and form validation.
 */

type PlanPrice = Pick<PublicPlan, "priceCents" | "currency" | "interval" | "intervalCount">;

/** "$49.00" */
export function planAmount(plan: Pick<PublicPlan, "priceCents" | "currency">): string {
  return formatMoney(plan.priceCents, plan.currency);
}

/** "$49.00/month", "$120.00 every 3 months" */
export function planPriceLine(plan: PlanPrice): string {
  const every = intervalLabel(plan.interval, plan.intervalCount);
  return `${planAmount(plan)}${every.startsWith("/") ? "" : " "}${every}`;
}

/** "every month", "every 3 months" */
export function everyWords(interval: BillingInterval, intervalCount = 1): string {
  return intervalCount <= 1 ? `every ${interval}` : `every ${intervalCount} ${interval}s`;
}

/**
 * The recurring-charge consent next to the required checkbox: the amount,
 * how often, that it renews on its own until cancelled, and how to cancel.
 */
export function consentText(plan: PlanPrice): string {
  return (
    `I agree to be charged ${planAmount(plan)} today and ${everyWords(plan.interval, plan.intervalCount)} after that ` +
    "until I cancel. My membership renews automatically. I can cancel anytime from my member page."
  );
}

/** Splits a headline so its last word is outlined, like the rest of the display type. */
export function headlineLines(headline: string): DisplayLine[] {
  const words = headline.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return [headline.trim()];
  return [[{ text: words.slice(0, -1).join(" ") }, { text: words[words.length - 1]!, outline: true }]];
}

/** Engine tone -> StatusTag tone. The status word is always shown with it. */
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

/** "Questions about your membership? Call the front desk at (580) 555-0142." */
export function membershipContactLine(f: { contactPhone: string | null; contactEmail: string | null }): string {
  if (f.contactPhone) return `Questions about your membership? Call the front desk at ${formatPhone(f.contactPhone)}.`;
  if (f.contactEmail) return `Questions about your membership? Email ${f.contactEmail}.`;
  return "Questions about your membership? Ask at the front desk.";
}

/** Short version for inline sentences: "call the front desk at (580) 555-0142" */
export function reachTheDesk(f: { contactPhone: string | null; contactEmail: string | null }): string {
  if (f.contactPhone) return `call the front desk at ${formatPhone(f.contactPhone)}`;
  if (f.contactEmail) return `email ${f.contactEmail}`;
  return "ask at the front desk";
}

// ------------------------------------------------------------------ join form

export interface JoinValues {
  name: string;
  email: string;
  phone: string;
  acceptTerms: boolean;
}

export type JoinErrors = Partial<Record<keyof JoinValues, string>>;

export const CONSENT_REQUIRED_COPY = "Check the box to agree to the recurring charge.";

/** Shared by the form (instant) and the server action (before the engine, which re-validates). */
export function validateJoin(v: JoinValues): JoinErrors {
  const errors: JoinErrors = {};
  if (!v.name.trim()) errors.name = "Enter your name.";
  else if (v.name.trim().length > 120) errors.name = "Use 120 characters or fewer.";
  if (phoneDigits(v.phone).length !== 10) errors.phone = "Enter a 10-digit phone number.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.email.trim()) || v.email.trim().length > 254) {
    errors.email = "Enter an email address, like name@example.com.";
  }
  if (!v.acceptTerms) errors.acceptTerms = CONSENT_REQUIRED_COPY;
  return errors;
}

// ----------------------------------------------------------- urls and params

/** First value of a search param. */
export function firstParam(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** A provider checkout session id from the return URL, or undefined if it doesn't look like one. */
export function cleanSessionId(v: string | string[] | undefined): string | undefined {
  const value = firstParam(v)?.trim();
  return value && /^[A-Za-z0-9_-]{1,255}$/.test(value) ? value : undefined;
}

/**
 * Only follow links the engine hands back if they are http(s) URLs or
 * same-site paths: never javascript:, data: or protocol-relative "//host".
 */
export function isSafeRedirect(url: string | null | undefined): url is string {
  if (!url) return false;
  if (url.startsWith("/")) return !url.startsWith("//") && !url.startsWith("/\\");
  const parsed = URL.parse(url);
  return !!parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password;
}

// -------------------------------------------------------------- demo checkout

/** Test cards for the demo checkout (fake payments only). */
export const TEST_CARDS = [
  { number: "4242424242424242", outcome: "Payment succeeds" },
  { number: "4000000000000002", outcome: "Card is declined" },
  { number: "4000002760003184", outcome: "Asks you to authenticate" },
] as const;
