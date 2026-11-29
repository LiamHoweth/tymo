import "server-only";
import type Stripe from "stripe";
import { getStripe } from "./stripe-client";
import { createStripePaymentProvider, isResourceMissing, loadPaymentDetails } from "./stripe";
import {
  accountStatusFromV1,
  checkoutInfoFromStripe,
  disputeInfoFromStripe,
  idOf,
  invoiceInfoFromStripe,
  paymentDetailsFromCharge,
  paymentDetailsFromIntent,
  payoutInfoFromStripe,
  refundInfoFromStripe,
  subscriptionInfoFromStripe,
} from "./stripe-map";
import type { PaymentEvent } from "./types";
import { eventAccountId } from "./webhook-verify";

/**
 * Stripe webhook event -> normalized PaymentEvent.
 *
 * Webhook payloads can arrive late, twice, or out of order, so the adapter
 * never trusts the embedded object: it re-reads the latest version from
 * Stripe on the event's connected account and stamps `observedAt` with the
 * moment that read started (the snapshot reflects at least everything
 * before it). If Stripe says the object no longer exists, the embedded
 * object is mapped instead with `observedAt` = the event's creation time,
 * so it can never overwrite a fresher snapshot. Network and 5xx errors
 * propagate: the webhook route answers 500 and Stripe redelivers.
 */

/** Events the Connect webhook endpoint subscribes to ("events on connected accounts"). */
export const STRIPE_WEBHOOK_EVENTS = [
  "account.updated",
  "payment_intent.created",
  "payment_intent.amount_capturable_updated",
  "payment_intent.processing",
  "payment_intent.requires_action",
  "payment_intent.payment_failed",
  "payment_intent.succeeded",
  "payment_intent.canceled",
  "charge.succeeded",
  "charge.captured",
  "charge.updated",
  "charge.failed",
  "charge.expired",
  "charge.refunded",
  "charge.refund.updated",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
  "refund.created",
  "refund.updated",
  "refund.failed",
  "payout.created",
  "payout.updated",
  "payout.paid",
  "payout.failed",
  "payout.canceled",
  "payout.reconciliation_completed",
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "customer.subscription.pending_update_applied",
  "customer.subscription.pending_update_expired",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "invoice.finalized",
  "invoice.updated",
  "invoice.voided",
  "invoice.marked_uncollectible",
] as const satisfies readonly Stripe.WebhookEndpointCreateParams.EnabledEvent[];

const INVOICE_EVENTS = new Set<string>([
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "invoice.finalized",
  "invoice.updated",
  "invoice.voided",
  "invoice.marked_uncollectible",
]);

type Family = "account" | "payment_intent" | "charge" | "refund" | "dispute" | "payout" | "checkout" | "subscription" | "invoice";

/** Which object family an event type belongs to; null = not a payments event Tymo applies. */
export function eventFamily(type: string): Family | null {
  if (type === "account.updated") return "account";
  if (type.startsWith("payment_intent.")) return "payment_intent";
  if (type.startsWith("charge.dispute.")) return "dispute";
  if (type === "charge.refund.updated" || type.startsWith("refund.")) return "refund";
  if (type.startsWith("charge.")) return "charge";
  if (type.startsWith("payout.")) return "payout";
  if (type.startsWith("checkout.session.")) return "checkout";
  if (type.startsWith("customer.subscription.")) return "subscription";
  if (INVOICE_EVENTS.has(type)) return "invoice";
  return null;
}

type Body = PaymentEvent extends infer E ? (E extends PaymentEvent ? Omit<E, "eventId" | "sourceType" | "accountId" | "observedAt" | "livemode"> : never) : never;

export async function toPaymentEvent(event: Stripe.Event, client: () => Stripe = getStripe): Promise<PaymentEvent> {
  const accountId = eventAccountId(event);
  const base = { eventId: event.id, sourceType: event.type, accountId, livemode: event.livemode };
  const eventTime = new Date(event.created * 1000);
  const ignored = (): PaymentEvent => ({ ...base, observedAt: eventTime, kind: "ignored" });

  const family = eventFamily(event.type);
  // Tymo only charges on connected accounts; platform-account objects have no facility.
  if (!family || !accountId) return ignored();

  /** Re-read from Stripe; fall back to the embedded object when Stripe no longer has it. */
  const snapshot = async (fetch: () => Promise<Body>, fallback: () => Body | null): Promise<PaymentEvent> => {
    const startedAt = new Date();
    try {
      return { ...base, observedAt: startedAt, ...(await fetch()) } as PaymentEvent;
    } catch (err) {
      if (!isResourceMissing(err)) throw err;
      const body = fallback();
      return body ? ({ ...base, observedAt: eventTime, ...body } as PaymentEvent) : ignored();
    }
  };

  const stripe = client();
  const stripeAccount = accountId;
  const provider = createStripePaymentProvider(() => stripe);
  const object = event.data.object as unknown;

  switch (family) {
    case "account": {
      const embedded = object as Stripe.Account;
      return snapshot(
        async () => ({ kind: "account", account: { ...accountStatusFromV1(await stripe.accounts.retrieve(accountId)), accountId } }),
        () => ({ kind: "account", account: { ...accountStatusFromV1(embedded), accountId } }),
      );
    }
    case "payment_intent": {
      const embedded = object as Stripe.PaymentIntent;
      return snapshot(
        async () => ({ kind: "payment", payment: await loadPaymentDetails(stripe, stripeAccount, embedded.id) }),
        () => ({ kind: "payment", payment: paymentDetailsFromIntent(embedded) }),
      );
    }
    case "charge": {
      const charge = object as Stripe.Charge;
      const paymentIntentId = idOf(charge.payment_intent);
      if (!paymentIntentId) return ignored();
      return snapshot(
        async () => ({ kind: "payment", payment: await loadPaymentDetails(stripe, stripeAccount, paymentIntentId) }),
        () => {
          const payment = paymentDetailsFromCharge(charge);
          return payment ? { kind: "payment", payment } : null;
        },
      );
    }
    case "refund": {
      const embedded = object as Stripe.Refund;
      return snapshot(
        async () => ({ kind: "refund", refund: refundInfoFromStripe(await stripe.refunds.retrieve(embedded.id, {}, { stripeAccount })) }),
        () => ({ kind: "refund", refund: refundInfoFromStripe(embedded) }),
      );
    }
    case "dispute": {
      const embedded = object as Stripe.Dispute;
      return snapshot(
        async () => ({ kind: "dispute", dispute: disputeInfoFromStripe(await stripe.disputes.retrieve(embedded.id, {}, { stripeAccount })) }),
        () => ({ kind: "dispute", dispute: disputeInfoFromStripe(embedded) }),
      );
    }
    case "payout": {
      const embedded = object as Stripe.Payout;
      return snapshot(
        async () => ({ kind: "payout", payout: payoutInfoFromStripe(await stripe.payouts.retrieve(embedded.id, {}, { stripeAccount })) }),
        () => ({ kind: "payout", payout: payoutInfoFromStripe(embedded) }),
      );
    }
    case "checkout": {
      const embedded = object as Stripe.Checkout.Session;
      return snapshot(
        async () => ({ kind: "checkout", session: await provider.getCheckoutSession({ stripeAccountId: stripeAccount, sessionId: embedded.id }) }),
        () => ({ kind: "checkout", session: checkoutInfoFromStripe(embedded) }),
      );
    }
    case "subscription": {
      const embedded = object as Stripe.Subscription;
      return snapshot(
        async () => ({
          kind: "subscription",
          subscription: await provider.getSubscription({ stripeAccountId: stripeAccount, subscriptionId: embedded.id }),
        }),
        () => ({ kind: "subscription", subscription: subscriptionInfoFromStripe(embedded) }),
      );
    }
    case "invoice": {
      const embedded = object as Stripe.Invoice;
      return snapshot(
        async () => ({ kind: "invoice", invoice: await provider.getInvoice({ stripeAccountId: stripeAccount, invoiceId: embedded.id }) }),
        () => ({ kind: "invoice", invoice: invoiceInfoFromStripe(embedded) }),
      );
    }
  }
}
