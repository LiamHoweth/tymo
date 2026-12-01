/**
 * Every operation a company app may call on Tymo services, and how the
 * server authorizes it. Anything not listed here is refused.
 *
 * kind:
 * - "slug":    public booking op; args[0] is the tenant slug and must be one
 *              the credential covers.
 * - "staff":   staff op; the server builds the staff context from the
 *              x-tymo-staff-session token and the client's ctx argument is
 *              never sent. The session's tenant must be covered.
 * - "session": a fake-payments checkout session id; the server looks up its
 *              tenant and checks coverage.
 * - "auth":    staff sign-in plumbing, scoped to the credential's tenants.
 * - "client":  per-caller helpers (rate limiting) keyed by the credential.
 *
 * app: which kind of company credential may call it.
 */
export type OpKind = "slug" | "staff" | "session" | "auth" | "client";

export interface OpSpec {
  app: "web" | "staff" | "any";
  kind: OpKind;
  /** Staff ops that need the owner role on top of the engine's own checks. */
  owner?: boolean;
}

const web = (kind: OpKind = "slug"): OpSpec => ({ app: "web", kind });
const staff = (owner = false): OpSpec => ({ app: "staff", kind: "staff", owner });

export const API_OPS = {
  // Renter booking (company web)
  "public.getFacility": web(),
  "public.getFieldGroups": web(),
  "public.getDateChips": web(),
  "public.getDayAvailability": web(),
  "public.startCheckout": web(),
  "public.saveCheckoutDetails": web(),
  "public.preparePayment": web(),
  "public.submitRequest": web(),
  "public.abandonCheckout": web(),
  "public.getBookingByToken": web(),
  "public.cancelByToken": web(),
  // Renter memberships (company web)
  "memberships.listPublicPlans": web(),
  "memberships.startMembershipCheckout": web(),
  "memberships.getPublicMembership": web(),
  "memberships.createMembershipPortalUrl": web(),
  "memberships.getFakeCheckout": web("session"),
  "memberships.completeFakeCheckout": web("session"),

  // Staff app: bookings, calendar, blocks, settings
  "staff.getFacility": staff(),
  "staff.getApprovalQueue": staff(),
  "staff.approveBooking": staff(),
  "staff.declineBooking": staff(),
  "staff.cancelBooking": staff(),
  "staff.getBookingDetail": staff(),
  "staff.saveStaffNotes": staff(),
  "staff.resendCustomerLink": staff(),
  "staff.getCalendarDay": staff(),
  "staff.getCalendarWeek": staff(),
  "staff.previewBlock": staff(),
  "staff.createBlock": staff(),
  "staff.removeBlock": staff(),
  "staff.listBlocks": staff(),
  "staff.getSetupChecklist": staff(),
  "staff.confirmFieldsAndPrices": staff(),
  "staff.setBookingsEnabled": staff(),
  "staff.getSettings": staff(),
  "staff.updateResourcePrice": staff(),
  "staff.inviteStaff": staff(),
  // Staff app: memberships
  "memberships.listPlans": staff(),
  "memberships.createPlan": staff(),
  "memberships.updatePlan": staff(),
  "memberships.archivePlan": staff(),
  "memberships.listMemberships": staff(),
  "memberships.getMembership": staff(),
  "memberships.cancelMembership": staff(),
  "memberships.resumeMembership": staff(),
  "memberships.simulateMembershipRenewal": staff(),
  // Staff app: payments
  "finance.getFinanceSummary": staff(),
  "finance.listTransactions": staff(),
  "finance.getTransaction": staff(),
  "finance.refundTransaction": staff(),
  "finance.exportTransactionsCsv": staff(),
  "finance.listPayouts": staff(),
  "finance.listDisputes": staff(),
  "finance.getConnectStatus": staff(),
  "finance.syncWithStripe": staff(),
  "connect.createOnboardingUrl": staff(true),
  "connect.refreshConnectStatus": staff(true),

  // Staff sign-in
  "auth.getSession": { app: "staff", kind: "auth" },
  "auth.requestMagicLink": { app: "staff", kind: "auth" },
  "auth.consumeMagicLink": { app: "staff", kind: "auth" },
  "auth.signOut": { app: "staff", kind: "auth" },
  "auth.demoSignIn": { app: "staff", kind: "auth" },

  // Either app
  "security.rateLimit": { app: "any", kind: "client" },
} as const satisfies Record<string, OpSpec>;

export type ApiOp = keyof typeof API_OPS;

export function isApiOp(op: string): op is ApiOp {
  return Object.prototype.hasOwnProperty.call(API_OPS, op);
}
