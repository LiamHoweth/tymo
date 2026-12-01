import "server-only";
import { createOnboardingUrl, refreshConnectStatus } from "@tymo/platform/payments/connect";
import {
  createMagicLinkUrl,
  demoUserId,
  endSession,
  exchangeMagicLink,
  requestMagicLink,
  sessionFromToken,
  type StaffSession,
} from "@tymo/platform/auth";
import { PermissionError } from "@tymo/platform/auth/permissions";
import { rateLimit } from "@tymo/platform/security/rate-limit";
import { API_OPS, isApiOp, type ApiOp } from "@tymo/platform/api/ops";
import type { ApiErrorBody, ApiErrorCode, ApiOkBody } from "@tymo/platform/api/wire";
import { authenticateCompanyKey, clientCoversTenant, type CompanyClient } from "@tymo/shared/company-clients";
import * as pub from "./public";
import * as staff from "./staff";
import * as mem from "./memberships";
import * as fin from "./finance";

/**
 * The company API: how company web and staff apps (in their own Railway
 * projects) use the booking engine that runs in Tymo services. Transport
 * lives in apps/tymo-services (POST /api/company/v1/<op>); this module is the
 * policy, so it is unit tested against PGlite.
 *
 * Every call: (1) the company credential must be valid, (2) the op must be
 * on the allowlist for that credential's app, (3) the tenant the call acts
 * on must be one the credential covers, taken from the slug argument, the
 * staff session (never from the client's ctx) or the checkout session.
 * Engine functions keep their own row-level security, role checks, token
 * checks and idempotency.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- a dispatch table over heterogeneous engine signatures */
type AnyFn = (...args: any[]) => Promise<unknown>;

const SLUG_OPS: Partial<Record<ApiOp, AnyFn>> = {
  "public.getFacility": pub.getFacility,
  "public.getFieldGroups": pub.getFieldGroups,
  "public.getDateChips": pub.getDateChips,
  "public.getDayAvailability": pub.getDayAvailability,
  "public.startCheckout": pub.startCheckout,
  "public.saveCheckoutDetails": pub.saveCheckoutDetails,
  "public.preparePayment": pub.preparePayment,
  "public.submitRequest": pub.submitRequest,
  "public.abandonCheckout": pub.abandonCheckout,
  "public.getBookingByToken": pub.getBookingByToken,
  "public.cancelByToken": pub.cancelByToken,
  "memberships.listPublicPlans": mem.listPublicPlans,
  "memberships.startMembershipCheckout": mem.startMembershipCheckout,
  "memberships.getPublicMembership": mem.getPublicMembership,
  "memberships.createMembershipPortalUrl": mem.createMembershipPortalUrl,
};

const SESSION_OPS: Partial<Record<ApiOp, AnyFn>> = {
  "memberships.getFakeCheckout": mem.getFakeCheckout,
  "memberships.completeFakeCheckout": mem.completeFakeCheckout,
};

const STAFF_OPS: Partial<Record<ApiOp, (ctx: StaffSession, ...args: any[]) => Promise<unknown>>> = {
  "staff.getFacility": (ctx) => pub.getFacility(ctx.tenantSlug),
  "staff.getApprovalQueue": staff.getApprovalQueue,
  "staff.approveBooking": staff.approveBooking,
  "staff.declineBooking": staff.declineBooking,
  "staff.cancelBooking": staff.cancelBooking,
  "staff.getBookingDetail": staff.getBookingDetail,
  "staff.saveStaffNotes": staff.saveStaffNotes,
  "staff.resendCustomerLink": staff.resendCustomerLink,
  "staff.getCalendarDay": staff.getCalendarDay,
  "staff.getCalendarWeek": staff.getCalendarWeek,
  "staff.previewBlock": staff.previewBlock,
  "staff.createBlock": staff.createBlock,
  "staff.removeBlock": staff.removeBlock,
  "staff.listBlocks": staff.listBlocks,
  "staff.getSetupChecklist": staff.getSetupChecklist,
  "staff.confirmFieldsAndPrices": staff.confirmFieldsAndPrices,
  "staff.setBookingsEnabled": staff.setBookingsEnabled,
  "staff.getSettings": staff.getSettings,
  "staff.updateResourcePrice": staff.updateResourcePrice,
  "staff.inviteStaff": staff.inviteStaff,
  "memberships.listPlans": mem.listPlans,
  "memberships.createPlan": mem.createPlan,
  "memberships.updatePlan": mem.updatePlan,
  "memberships.archivePlan": mem.archivePlan,
  "memberships.listMemberships": mem.listMemberships,
  "memberships.getMembership": mem.getMembership,
  "memberships.cancelMembership": mem.cancelMembership,
  "memberships.resumeMembership": mem.resumeMembership,
  "memberships.simulateMembershipRenewal": mem.simulateMembershipRenewal,
  "finance.getFinanceSummary": fin.getFinanceSummary,
  "finance.listTransactions": fin.listTransactions,
  "finance.getTransaction": fin.getTransaction,
  "finance.refundTransaction": fin.refundTransaction,
  "finance.exportTransactionsCsv": fin.exportTransactionsCsv,
  "finance.listPayouts": fin.listPayouts,
  "finance.listDisputes": fin.listDisputes,
  "finance.getConnectStatus": fin.getConnectStatus,
  "finance.syncWithStripe": fin.syncWithStripe,
  "connect.createOnboardingUrl": (ctx) => createOnboardingUrl(ctx.tenantId),
  "connect.refreshConnectStatus": (ctx) => refreshConnectStatus(ctx.tenantId),
};
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface CompanyApiRequest {
  op: string;
  /** The company credential (TYMO_API_KEY), from the Authorization header. */
  key: string | null;
  /** Raw staff session token, for staff ops. */
  session: string | null;
  args: unknown;
}

export interface CompanyApiResponse {
  status: number;
  body: ApiOkBody | ApiErrorBody;
}

const MAX_ARGS = 8;

function fail(status: number, code: ApiErrorCode, message: string, permission?: string): CompanyApiResponse {
  return { status, body: { ok: false, error: { code, message, ...(permission ? { permission } : {}) } } };
}
const ok = (result: unknown): CompanyApiResponse => ({ status: 200, body: { ok: true, result: result ?? null } });

export async function handleCompanyApi(req: CompanyApiRequest): Promise<CompanyApiResponse> {
  const matches = authenticateCompanyKey(req.key);
  if (matches.length === 0) return fail(401, "unauthorized", "A valid Tymo API key is required.");
  if (!isApiOp(req.op)) return fail(404, "unknown_op", "Unknown operation.");
  const spec = API_OPS[req.op];
  const client: CompanyClient | undefined = matches.find((c) => spec.app === "any" || c.app === spec.app);
  if (!client) return fail(403, "forbidden", "This credential can't call that operation.");
  if (!Array.isArray(req.args) || req.args.length > MAX_ARGS) return fail(400, "bad_request", "Arguments must be a short array.");
  const args = req.args as unknown[];

  try {
    switch (spec.kind) {
      case "slug": {
        const slug = args[0];
        if (typeof slug !== "string" || !clientCoversTenant(client, slug)) {
          return fail(403, "forbidden", "This credential doesn't cover that facility.");
        }
        return ok(await SLUG_OPS[req.op]!(...args));
      }
      case "session": {
        const sessionId = args[0];
        if (typeof sessionId !== "string") return fail(400, "bad_request", "A checkout session id is required.");
        const slug = await mem.fakeCheckoutTenantSlug(sessionId);
        // Unknown sessions answer like the engine does (nothing found), without touching other facilities.
        if (slug && !clientCoversTenant(client, slug)) return fail(403, "forbidden", "This credential doesn't cover that facility.");
        return ok(await SESSION_OPS[req.op]!(...args));
      }
      case "staff": {
        const session = await sessionFromToken(req.session);
        if (!session) return fail(401, "signed_out", "Sign in again.");
        if (!clientCoversTenant(client, session.tenantSlug)) return fail(403, "forbidden", "This credential doesn't cover that facility.");
        if ("owner" in spec && spec.owner && session.role !== "owner") return fail(403, "owner_only", "Only the owner can do that.");
        // The client's ctx argument is never trusted: the session is the context.
        return ok(await STAFF_OPS[req.op]!(session, ...args));
      }
      case "auth":
        return ok(await handleAuth(req.op, client, args, req.session));
      case "client": {
        const [key, opts] = args as [unknown, { limit?: unknown; windowSeconds?: unknown } | undefined];
        if (typeof key !== "string" || key.length > 200 || typeof opts?.limit !== "number" || typeof opts?.windowSeconds !== "number") {
          return fail(400, "bad_request", "rateLimit(key, { limit, windowSeconds })");
        }
        return ok(await rateLimit(`${client.id}:${key}`, { limit: opts.limit, windowSeconds: opts.windowSeconds }));
      }
    }
  } catch (err) {
    if (err instanceof PermissionError) return fail(403, "permission", err.message, err.permission);
    console.error(`[api] ${req.op} failed for client ${client.id}`, err);
    return fail(500, "internal", "Something went wrong on Tymo's side.");
  }
}

async function handleAuth(op: ApiOp, client: CompanyClient, args: unknown[], sessionToken: string | null): Promise<unknown> {
  const tenantSlugs = client.tenants;
  switch (op) {
    case "auth.getSession": {
      const session = await sessionFromToken(sessionToken);
      return session && clientCoversTenant(client, session.tenantSlug) ? session : null;
    }
    case "auth.requestMagicLink":
      if (typeof args[0] === "string") await requestMagicLink(args[0], { tenantSlugs });
      return null;
    case "auth.consumeMagicLink":
      return typeof args[0] === "string" ? exchangeMagicLink(args[0], { tenantSlugs }) : { ok: false, reason: "invalid" };
    case "auth.signOut": {
      const session = await sessionFromToken(sessionToken);
      if (session && clientCoversTenant(client, session.tenantSlug)) await endSession(sessionToken);
      return null;
    }
    case "auth.demoSignIn": {
      // Demo credentials only, and only for a demo facility the credential covers.
      const role = args[0] === "staff" ? "staff" : "owner";
      const slug = typeof args[1] === "string" ? args[1] : "redbud";
      if (!client.demo || !clientCoversTenant(client, slug)) return { ok: false, reason: "invalid" };
      const userId = await demoUserId(role, slug);
      if (!userId) return { ok: false, reason: "invalid" };
      const url = await createMagicLinkUrl(userId);
      const token = new URL(url).pathname.split("/").pop() ?? "";
      return exchangeMagicLink(token, { tenantSlugs });
    }
    default:
      return null;
  }
}
