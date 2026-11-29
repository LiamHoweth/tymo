/**
 * Membership test shortcuts. Import after `vi.mock("server-only", ...)`.
 */
import { and, eq } from "drizzle-orm";
import type { DbHandle } from "@tymo/db/client";
import { memberships, paymentTransactions } from "@tymo/db/schema";
import type { SeededTenant } from "@tymo/company/seed";
import { completeFakeCheckout, createPlan, startMembershipCheckout } from "@tymo/company/memberships";
import type { PlanInput, StartMembershipInput } from "@tymo/shared/payments";
import type { PaymentEvent } from "@tymo/platform/payments/types";
import { ownerCtx } from "./booking";

export const CARDS = {
  good: "4242 4242 4242 4242",
  declined: "4000 0000 0000 0002",
  auth: "4000 0027 6000 3184",
  renewalsFail: "4000 0000 0000 0341",
} as const;

export const MEMBER = { name: "Quinn Harper", email: "quinn.harper@example.com", phone: "(405) 555-0170" };

export const ADULT_PLAN: PlanInput = {
  name: "Adult league monthly",
  description: "Weeknight league play.",
  priceCents: 4500,
  interval: "month",
};

let keyCounter = 0;
/** A fresh rate-limit identity per call so tests don't trip the checkout limiter by accident. */
export const clientKey = () => `ip:198.51.100.${++keyCounter % 250}-${keyCounter}`;

export async function makePlan(t: SeededTenant, input: Partial<PlanInput> = {}): Promise<string> {
  const res = await createPlan(ownerCtx(t), { ...ADULT_PLAN, ...input });
  if (!res.ok || !res.planId) throw new Error(`createPlan: ${res.message}`);
  return res.planId;
}

export function sessionIdOf(url: string): string {
  const id = url.split("/pay/fake/")[1];
  if (!id) throw new Error(`not a fake checkout url: ${url}`);
  return id;
}

export async function startJoin(
  t: SeededTenant,
  planId: string,
  member: Partial<StartMembershipInput> = {},
): Promise<{ token: string; sessionId: string; url: string }> {
  const res = await startMembershipCheckout(t.slug, { planId, ...MEMBER, acceptTerms: true, ...member }, { clientKey: clientKey() });
  if (!res.ok) throw new Error(`startMembershipCheckout: ${res.error} ${res.message}`);
  return { token: res.membershipToken, sessionId: sessionIdOf(res.url), url: res.url };
}

/** Start and pay a membership with a test card (default success). */
export async function join(t: SeededTenant, planId: string, card: string = CARDS.good, member: Partial<StartMembershipInput> = {}) {
  const started = await startJoin(t, planId, member);
  const paid = await completeFakeCheckout(started.sessionId, { cardNumber: card });
  if (!paid.ok) throw new Error(`completeFakeCheckout: ${paid.message}`);
  return { ...started, redirectUrl: paid.redirectUrl };
}

export async function membershipByToken(h: DbHandle, token: string) {
  const [m] = await h.db.select().from(memberships).where(eq(memberships.publicToken, token));
  return m;
}

export async function ledgerFor(h: DbHandle, tenantId: string, membershipId: string) {
  return h.db
    .select()
    .from(paymentTransactions)
    .where(and(eq(paymentTransactions.tenantId, tenantId), eq(paymentTransactions.membershipId, membershipId)))
    .orderBy(paymentTransactions.occurredAt, paymentTransactions.createdAt);
}

let eventCounter = 0;
type EventBody =
  | { kind: "subscription"; subscription: Extract<PaymentEvent, { kind: "subscription" }>["subscription"] }
  | { kind: "invoice"; invoice: Extract<PaymentEvent, { kind: "invoice" }>["invoice"] }
  | { kind: "checkout"; session: Extract<PaymentEvent, { kind: "checkout" }>["session"] }
  | { kind: "payment"; payment: Extract<PaymentEvent, { kind: "payment" }>["payment"] };

/** A hand-made provider event (unique id unless given). */
export function event(body: EventBody, opts: { accountId: string; observedAt: Date; eventId?: string; sourceType?: string }): PaymentEvent {
  return {
    eventId: opts.eventId ?? `evt_test_${++eventCounter}`,
    sourceType: opts.sourceType ?? `test.${body.kind}`,
    accountId: opts.accountId,
    observedAt: opts.observedAt,
    livemode: false,
    ...body,
  } as PaymentEvent;
}
