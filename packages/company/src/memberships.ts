import "server-only";
import type {
  FakeCheckoutView,
  FinanceActionResult,
  MembershipDetail,
  MembershipFilters,
  MembershipPage,
  MembershipPlanView,
  PlanInput,
  PublicMembershipView,
  PublicPlan,
  StartMembershipInput,
  StartMembershipResult,
} from "@tymo/shared/payments";
import type { FacilityPublic, StaffContext } from "@tymo/shared/types";

/**
 * Memberships: facility-defined recurring plans billed with Stripe Billing
 * on the facility's connected account (STUB signatures; the memberships
 * agent implements them). Staff functions run inside withTenant and check
 * permissions server-side (memberships.view, memberships.manage,
 * plans.manage from @tymo/platform/auth/permissions). Public functions find
 * the facility by slug and the member by an opaque public token.
 *
 * A membership is never marked active because a browser came back from
 * checkout: status changes only from verified provider state (webhook
 * events, or a server-side read of the Checkout Session / subscription).
 */

const notYet = (name: string): never => {
  throw new Error(`memberships.${name} is not implemented yet`);
};

// ---------------------------------------------------------------- staff

/** Every plan (active first) with member counts. Requires memberships.view. */
export async function listPlans(ctx: StaffContext): Promise<MembershipPlanView[]> {
  void ctx;
  return notYet("listPlans");
}

/** Requires plans.manage (owner). */
export async function createPlan(ctx: StaffContext, input: PlanInput): Promise<FinanceActionResult & { planId?: string }> {
  void ctx;
  void input;
  return notYet("createPlan");
}

/** Price or interval changes create a new Stripe Price; existing members keep theirs. Requires plans.manage. */
export async function updatePlan(ctx: StaffContext, planId: string, input: Partial<PlanInput>): Promise<FinanceActionResult> {
  void ctx;
  void planId;
  void input;
  return notYet("updatePlan");
}

/** Stop selling a plan; existing members keep renewing. Requires plans.manage. */
export async function archivePlan(ctx: StaffContext, planId: string): Promise<FinanceActionResult> {
  void ctx;
  void planId;
  return notYet("archivePlan");
}

/** Requires memberships.view. */
export async function listMemberships(ctx: StaffContext, filters: MembershipFilters = {}): Promise<MembershipPage> {
  void ctx;
  void filters;
  return notYet("listMemberships");
}

/** Null when missing or another facility's. Requires memberships.view. */
export async function getMembership(ctx: StaffContext, membershipId: string): Promise<MembershipDetail | null> {
  void ctx;
  void membershipId;
  return notYet("getMembership");
}

/** Cancel at period end (default) or now. Requires memberships.manage (owner). */
export async function cancelMembership(
  ctx: StaffContext,
  membershipId: string,
  input: { when: "period_end" | "now" },
): Promise<FinanceActionResult> {
  void ctx;
  void membershipId;
  void input;
  return notYet("cancelMembership");
}

/** Undo a pending cancel-at-period-end. Requires memberships.manage. */
export async function resumeMembership(ctx: StaffContext, membershipId: string): Promise<FinanceActionResult> {
  void ctx;
  void membershipId;
  return notYet("resumeMembership");
}

/** Fake payments (demo) only: simulate the next renewal succeeding or failing. Requires memberships.manage. */
export async function simulateMembershipRenewal(
  ctx: StaffContext,
  membershipId: string,
  outcome: "paid" | "failed",
): Promise<FinanceActionResult> {
  void ctx;
  void membershipId;
  void outcome;
  return notYet("simulateMembershipRenewal");
}

// --------------------------------------------------------------- public

/** Plans a facility sells, or null when the facility doesn't exist. */
export async function listPublicPlans(slug: string): Promise<{ facility: FacilityPublic; plans: PublicPlan[] } | null> {
  void slug;
  return notYet("listPublicPlans");
}

/**
 * Validate the member's details, create a pending membership and a hosted
 * checkout on the facility's account; returns the URL to redirect to.
 * `clientKey` identifies the caller for rate limiting (e.g. "ip:203.0.113.9").
 */
export async function startMembershipCheckout(
  slug: string,
  input: StartMembershipInput,
  opts: { clientKey: string },
): Promise<StartMembershipResult> {
  void slug;
  void input;
  void opts;
  return notYet("startMembershipCheckout");
}

/**
 * The member's private page. When `checkoutSessionId` is given (return from
 * checkout) and the membership is still pending, the server re-reads that
 * session from the provider before answering.
 */
export async function getPublicMembership(
  slug: string,
  token: string,
  opts: { checkoutSessionId?: string } = {},
): Promise<PublicMembershipView | null> {
  void slug;
  void token;
  void opts;
  return notYet("getPublicMembership");
}

/** Hosted billing portal link (update card, invoices, cancel at period end). */
export async function createMembershipPortalUrl(
  slug: string,
  token: string,
): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
  void slug;
  void token;
  return notYet("createMembershipPortalUrl");
}

/** Fake payments only: the fake hosted checkout page's data. */
export async function getFakeCheckout(sessionId: string): Promise<FakeCheckoutView | null> {
  void sessionId;
  return notYet("getFakeCheckout");
}

/**
 * Fake payments only: pay the fake checkout with a test card number.
 * 4242… succeeds, 4000 0000 0000 0002 declines, 4000 0027 6000 3184 needs
 * authentication (pass authenticated: true to complete it).
 */
export async function completeFakeCheckout(
  sessionId: string,
  input: { cardNumber: string; authenticated?: boolean },
): Promise<{ ok: true; redirectUrl: string } | { ok: false; message: string; needsAction?: boolean }> {
  void sessionId;
  void input;
  return notYet("completeFakeCheckout");
}

// ---------------------------------------------------------------- sweep

/**
 * Minute sweep for one tenant (called from jobs.ts runSweep): expire
 * pending memberships whose checkout was abandoned (older than 24 h), and
 * in Stripe mode re-read subscriptions that look stale. Never throws.
 */
export async function sweepMemberships(tenantId: string, now: Date): Promise<{ expired: number }> {
  void tenantId;
  void now;
  return { expired: 0 };
}
