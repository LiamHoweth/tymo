import type { PaymentProvider } from "./types";

/**
 * STUB (owned by the memberships agent): the fake provider's Stripe Billing
 * methods (plans, hosted checkout, subscriptions, invoices, portal), built
 * on ./fake-state.ts, plus helpers that simulate checkout completion and
 * renewals by producing normalized PaymentEvents.
 */
type BillingMethods = Pick<
  PaymentProvider,
  | "ensurePlanPrice"
  | "archivePrice"
  | "createSubscriptionCheckout"
  | "getCheckoutSession"
  | "getSubscription"
  | "getInvoice"
  | "setCancelAtPeriodEnd"
  | "cancelSubscriptionNow"
  | "ensurePortalConfiguration"
  | "createPortalSession"
>;

const notYet = (name: string) => async (): Promise<never> => {
  throw new Error(`fake ${name} is not implemented yet`);
};

export const fakeBillingMethods: BillingMethods = {
  ensurePlanPrice: notYet("ensurePlanPrice"),
  archivePrice: notYet("archivePrice"),
  createSubscriptionCheckout: notYet("createSubscriptionCheckout"),
  getCheckoutSession: notYet("getCheckoutSession"),
  getSubscription: notYet("getSubscription"),
  getInvoice: notYet("getInvoice"),
  setCancelAtPeriodEnd: notYet("setCancelAtPeriodEnd"),
  cancelSubscriptionNow: notYet("cancelSubscriptionNow"),
  ensurePortalConfiguration: notYet("ensurePortalConfiguration"),
  createPortalSession: notYet("createPortalSession"),
};
