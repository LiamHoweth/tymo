import "server-only";
import type Stripe from "stripe";
import { getStripe } from "./stripe-client";
import {
  accountStatusFromV1,
  checkoutInfoFromStripe,
  cleanDescriptor,
  holdInfoFromIntent,
  idOf,
  invoiceInfoFromStripe,
  paymentDetailsFromIntent,
  payoutInfoFromStripe,
  subscriptionInfoFromStripe,
  type PaymentExtras,
} from "./stripe-map";
import type { PaymentDetails, PaymentProvider } from "./types";

// Pure helpers live in ./stripe-map; existing callers import them from here.
export { accountStatusFromV1, cleanDescriptor, holdInfoFromIntent, mapIntentStatus } from "./stripe-map";

/**
 * Stripe Connect implementation of PaymentProvider.
 *
 * Money flow (docs/ARCHITECTURE.md "Payments"): direct charges on the
 * facility's connected account (every call sends the Stripe-Account header
 * via the `stripeAccount` request option), `capture_method: "manual"` so the
 * card is only held until staff approve, and Tymo's cut as
 * `application_fee_amount`. Refunds come out of the facility's balance and
 * return Tymo's fee in proportion (`refund_application_fee: true`).
 * Memberships are Stripe Billing subscriptions on the connected account
 * (Products/Prices live there too) sold through hosted Checkout with Tymo's
 * cut as `subscription_data.application_fee_percent`, managed through a
 * Billing Portal configuration created on that account.
 *
 * Connected accounts use Accounts v2 (`stripe.v2.core.accounts`), which the
 * installed SDK supports natively: `dashboard: "full"` gives the facility its
 * own full Stripe Dashboard, and `defaults.responsibilities` sets
 * `fees_collector: "stripe"` (the facility pays Stripe's processing fees
 * directly) and `losses_collector: "stripe"` (Stripe, not Tymo, carries
 * negative-balance risk). This is the v2 equivalent of the v1
 * `controller: { stripe_dashboard: { type: "full" }, fees: { payer: "account" },
 * losses: { payments: "stripe" } }`. Onboarding uses v2 account links.
 * Accounts v2 accounts are also v1 `acct_` objects, so status reads use
 * `accounts.retrieve` (charges_enabled, details_submitted, payouts_enabled),
 * the same fields the v1 `account.updated` webhook carries.
 *
 * Error semantics: when Stripe answers "no" (card declined, wrong state,
 * bad request) methods with a result type return it; network failures,
 * rate limits and 5xx are rethrown so the caller retries with the same
 * idempotency key instead of concluding the operation failed.
 */

interface StripeErrorLike {
  type?: string;
  code?: string;
  message?: string;
}

function asStripeError(err: unknown): StripeErrorLike | null {
  if (err && typeof err === "object" && "type" in err && typeof (err as StripeErrorLike).type === "string") {
    return err as StripeErrorLike;
  }
  return null;
}

/**
 * A "final" error means Stripe answered and said no (declined, wrong state,
 * bad request): the caller can safely treat the operation as failed.
 * Anything else (network, rate limit, 5xx) is rethrown so the caller can
 * retry with the same idempotency key instead of concluding it failed.
 */
export function isFinalError(err: unknown): err is StripeErrorLike {
  const e = asStripeError(err);
  return !!e && (e.type === "StripeCardError" || e.type === "StripeInvalidRequestError");
}

/** Stripe says the object doesn't exist (404 resource_missing). */
export function isResourceMissing(err: unknown): boolean {
  return asStripeError(err)?.code === "resource_missing";
}

function requireAccount(stripeAccountId: string | null): string {
  if (!stripeAccountId) throw new Error("This facility has no connected Stripe account yet.");
  return stripeAccountId;
}

/** Stripe list endpoints take 1..100. */
function pageSize(limit: number): number {
  if (!Number.isFinite(limit)) return 100;
  return Math.min(100, Math.max(1, Math.floor(limit)));
}

/** Bare host name from a domain or URL ("https://Redbud.example/book" -> "redbud.example"). */
export function normalizeDomain(input: string): string | null {
  let host = input.trim().toLowerCase();
  if (!host) return null;
  try {
    host = new URL(host.includes("://") ? host : `https://${host}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/\.$/, "");
  // Wallets need a public DNS name: no localhost, no bare IPs, at least one dot.
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(host)) return null;
  if (host.endsWith(".localhost") || host.endsWith(".test") || host.endsWith(".local")) return null;
  return host;
}

const PAYMENT_EXPAND = "latest_charge.balance_transaction";

/**
 * Lookups the mapper can't do from the intent alone. Each is skipped when
 * it can't apply, so a typical booking payment costs no extra calls:
 *  - invoiceId: invoicePayments.list (payments without a booking_id only);
 *  - applicationFeeRefundedCents: the platform's ApplicationFee (refunded charges only);
 *  - disputeStatus: disputes.list (disputed charges only).
 */
async function paymentExtras(
  stripe: Stripe,
  stripeAccount: string,
  intent: Stripe.PaymentIntent,
  opts: { lookupInvoice: boolean },
): Promise<PaymentExtras> {
  const extras: PaymentExtras = {};
  const charge = intent.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge : null;

  if (opts.lookupInvoice && !intent.metadata?.booking_id) {
    const list = await stripe.invoicePayments.list(
      { payment: { type: "payment_intent", payment_intent: intent.id }, limit: 1 },
      { stripeAccount },
    );
    extras.invoiceId = idOf(list.data[0]?.invoice ?? null);
  }

  if (charge && charge.amount_refunded > 0 && charge.application_fee) {
    if (typeof charge.application_fee === "object") {
      extras.applicationFeeRefundedCents = charge.application_fee.amount_refunded;
    } else {
      try {
        // Application fees belong to the platform: no Stripe-Account header.
        const fee = await stripe.applicationFees.retrieve(charge.application_fee);
        extras.applicationFeeRefundedCents = fee.amount_refunded;
      } catch (err) {
        if (!isFinalError(err)) throw err;
      }
    }
  }

  if (charge?.disputed) {
    const disputes = await stripe.disputes.list({ payment_intent: intent.id, limit: 1 }, { stripeAccount });
    extras.disputeStatus = disputes.data[0]?.status ?? "disputed";
  }
  return extras;
}

async function loadPaymentDetails(stripe: Stripe, stripeAccount: string, paymentIntentId: string): Promise<PaymentDetails> {
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: [PAYMENT_EXPAND] }, { stripeAccount });
  return paymentDetailsFromIntent(intent, await paymentExtras(stripe, stripeAccount, intent, { lookupInvoice: true }));
}

/** Build the provider around a client getter (tests pass a mocked client). */
export function createStripePaymentProvider(client: () => Stripe): PaymentProvider {
  return {
    mode: "stripe",

    async createHold(args) {
      const stripeAccount = requireAccount(args.stripeAccountId);
      const params: Stripe.PaymentIntentCreateParams = {
        amount: args.amountCents,
        currency: args.currency,
        capture_method: "manual",
        // `payment_method_types` was removed from PaymentIntent create in the
        // 2026-09-30 API; `allowed_payment_method_types` is its replacement.
        // Apple Pay / Google Pay payments are card PaymentMethods.
        allowed_payment_method_types: ["card"],
        application_fee_amount: args.applicationFeeCents,
        description: args.description,
        metadata: args.metadata,
      };
      const suffix = cleanDescriptor(args.statementDescriptorSuffix);
      if (suffix) params.statement_descriptor_suffix = suffix;
      if (args.receiptEmail) params.receipt_email = args.receiptEmail;
      const intent = await client().paymentIntents.create(params, {
        stripeAccount,
        idempotencyKey: args.idempotencyKey,
      });
      return { paymentIntentId: intent.id, clientSecret: intent.client_secret };
    },

    async getHold({ stripeAccountId, paymentIntentId }) {
      const intent = await client().paymentIntents.retrieve(
        paymentIntentId,
        { expand: ["latest_charge"] },
        { stripeAccount: requireAccount(stripeAccountId) },
      );
      return holdInfoFromIntent(intent);
    },

    async capture({ stripeAccountId, paymentIntentId, idempotencyKey }) {
      const stripeAccount = requireAccount(stripeAccountId);
      try {
        const intent = await client().paymentIntents.capture(paymentIntentId, {}, { stripeAccount, idempotencyKey });
        return { ok: true, amountCapturedCents: intent.amount_received };
      } catch (err) {
        if (!isFinalError(err)) throw err;
        // Captured earlier under another key: report the capture, not a failure.
        if (err.code === "payment_intent_unexpected_state") {
          const intent = await client().paymentIntents.retrieve(paymentIntentId, {}, { stripeAccount });
          if (intent.status === "succeeded") return { ok: true, amountCapturedCents: intent.amount_received };
        }
        return { ok: false, reason: err.message || "The card could not be charged." };
      }
    },

    async cancel({ stripeAccountId, paymentIntentId, idempotencyKey }) {
      const stripeAccount = requireAccount(stripeAccountId);
      try {
        await client().paymentIntents.cancel(paymentIntentId, {}, { stripeAccount, idempotencyKey });
      } catch (err) {
        const e = asStripeError(err);
        if (e?.code === "payment_intent_unexpected_state") {
          // Already canceled (or the hold lapsed and Stripe canceled it): nothing to release.
          const intent = await client().paymentIntents.retrieve(paymentIntentId, {}, { stripeAccount });
          if (intent.status === "canceled") return;
        }
        throw err;
      }
    },

    async refund({ stripeAccountId, paymentIntentId, amountCents, refundApplicationFee, idempotencyKey, metadata }) {
      const stripeAccount = requireAccount(stripeAccountId);
      try {
        const refund = await client().refunds.create(
          {
            payment_intent: paymentIntentId,
            amount: amountCents,
            refund_application_fee: refundApplicationFee,
            ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
          },
          { stripeAccount, idempotencyKey },
        );
        if (refund.status === "failed" || refund.status === "canceled") {
          return { ok: false, reason: refund.failure_reason || "The refund failed." };
        }
        return { ok: true, refundId: refund.id, amountRefundedCents: refund.amount };
      } catch (err) {
        if (!isFinalError(err)) throw err;
        return { ok: false, reason: err.message || "The refund failed." };
      }
    },

    // ---- Connect

    async createConnectedAccount({ tenantId, legalName, email, websiteUrl, statementDescriptor, country, currency }) {
      const descriptor = cleanDescriptor(statementDescriptor) ?? cleanDescriptor(legalName);
      const account = await client().v2.core.accounts.create(
        {
          display_name: legalName,
          ...(email ? { contact_email: email } : {}),
          dashboard: "full",
          identity: {
            // Accounts v2 takes ISO 3166-1 alpha-2 in lower case ("us").
            country: (country || "US").trim().toLowerCase(),
            business_details: { registered_name: legalName },
          },
          defaults: {
            currency: (currency || "usd").trim().toLowerCase(),
            locales: ["en-US"],
            profile: {
              business_url: websiteUrl,
              product_description: "Sports field and facility rentals, booked and paid online.",
            },
            responsibilities: { fees_collector: "stripe", losses_collector: "stripe" },
          },
          configuration: {
            merchant: {
              capabilities: { card_payments: { requested: true } },
              ...(descriptor ? { statement_descriptor: { descriptor } } : {}),
            },
          },
          metadata: { tenant_id: tenantId },
        },
        { idempotencyKey: `connect-account-${tenantId}` },
      );
      return { stripeAccountId: account.id };
    },

    async createOnboardingLink({ stripeAccountId, refreshUrl, returnUrl }) {
      const link = await client().v2.core.accountLinks.create({
        account: stripeAccountId,
        use_case: {
          type: "account_onboarding",
          account_onboarding: {
            refresh_url: refreshUrl,
            return_url: returnUrl,
            collection_options: { fields: "eventually_due" },
          },
        },
      });
      return { url: link.url };
    },

    async getAccountStatus({ stripeAccountId }) {
      const account = await client().accounts.retrieve(stripeAccountId);
      return accountStatusFromV1(account);
    },

    async registerWalletDomain({ stripeAccountId, domain }) {
      const stripeAccount = requireAccount(stripeAccountId);
      const domainName = normalizeDomain(domain);
      if (!domainName) {
        return { ok: false, message: "Apple Pay and Google Pay need the website's public domain name (like book.example.com)." };
      }
      const stripe = client();
      try {
        const existing = await stripe.paymentMethodDomains.list({ domain_name: domainName, limit: 1 }, { stripeAccount });
        let record = existing.data.find((d) => d.domain_name === domainName) ?? null;
        if (!record) {
          record = await stripe.paymentMethodDomains.create(
            { domain_name: domainName, enabled: true },
            { stripeAccount, idempotencyKey: `wallet-domain-${stripeAccount}-${domainName}` },
          );
        } else {
          if (!record.enabled) record = await stripe.paymentMethodDomains.update(record.id, { enabled: true }, { stripeAccount });
          // Re-check a wallet that failed verification earlier (the owner may have fixed it since).
          if (record.apple_pay?.status !== "active" || record.google_pay?.status !== "active") {
            record = await stripe.paymentMethodDomains.validate(record.id, {}, { stripeAccount });
          }
        }
        return walletDomainResult(record);
      } catch (err) {
        if (!isFinalError(err)) throw err;
        return { ok: false, message: err.message || "Stripe could not register this domain." };
      }
    },

    // ---- finance: ledger snapshots

    async getPaymentDetails({ stripeAccountId, paymentIntentId }) {
      return loadPaymentDetails(client(), requireAccount(stripeAccountId), paymentIntentId);
    },

    async listPayments({ stripeAccountId, createdAfter, limit }) {
      const stripeAccount = requireAccount(stripeAccountId);
      const stripe = client();
      const createdAfterSec = Math.floor(createdAfter.getTime() / 1000);
      // One page, newest first (Stripe's list order).
      const page = await stripe.paymentIntents.list(
        { created: { gt: createdAfterSec }, limit: pageSize(limit), expand: [`data.${PAYMENT_EXPAND}`] },
        { stripeAccount },
      );
      // Membership payments are recognized by their invoice. One list of the
      // window's invoice payments links them all, instead of a lookup per
      // payment (an hour of slack: the invoice payment can predate its intent).
      const invoiceByIntent = new Map<string, string>();
      if (page.data.some((intent) => !intent.metadata?.booking_id)) {
        const invoicePayments = await stripe.invoicePayments.list(
          { created: { gte: createdAfterSec - 3600 }, limit: 100 },
          { stripeAccount },
        );
        for (const entry of invoicePayments.data) {
          const intentId = entry.payment?.type === "payment_intent" ? idOf(entry.payment.payment_intent ?? null) : null;
          const invoiceId = idOf(entry.invoice);
          if (intentId && invoiceId && !invoiceByIntent.has(intentId)) invoiceByIntent.set(intentId, invoiceId);
        }
      }
      const results: PaymentDetails[] = [];
      for (const intent of page.data) {
        const extras = await paymentExtras(stripe, stripeAccount, intent, { lookupInvoice: false });
        extras.invoiceId = invoiceByIntent.get(intent.id) ?? null;
        results.push(paymentDetailsFromIntent(intent, extras));
      }
      return results;
    },

    async listPayouts({ stripeAccountId, limit }) {
      const page = await client().payouts.list({ limit: pageSize(limit) }, { stripeAccount: requireAccount(stripeAccountId) });
      return page.data.map(payoutInfoFromStripe);
    },

    // ---- memberships: Stripe Billing on the connected account

    async ensurePlanPrice(args) {
      const stripeAccount = requireAccount(args.stripeAccountId);
      const stripe = client();
      const metadata = { tenant_id: args.tenantId, plan_id: args.planId };
      const description = args.description?.trim() || undefined;
      let productId = args.productId;
      if (!productId) {
        const product = await stripe.products.create(
          { name: args.name, ...(description ? { description } : {}), metadata },
          { stripeAccount, idempotencyKey: `plan-product-${args.planId}` },
        );
        productId = product.id;
      } else {
        // Keep the name customers see on Checkout, invoices and the portal current.
        await stripe.products.update(productId, { name: args.name, ...(description ? { description } : {}) }, { stripeAccount });
      }
      const price = await stripe.prices.create(
        {
          product: productId,
          currency: args.currency.toLowerCase(),
          unit_amount: args.unitAmountCents,
          recurring: { interval: args.interval, interval_count: args.intervalCount },
          metadata,
        },
        { stripeAccount, idempotencyKey: args.idempotencyKey },
      );
      return { productId, priceId: price.id };
    },

    async archivePrice({ stripeAccountId, priceId }) {
      try {
        await client().prices.update(priceId, { active: false }, { stripeAccount: requireAccount(stripeAccountId) });
      } catch (err) {
        if (isResourceMissing(err)) return; // nothing left to archive
        throw err;
      }
    },

    async createSubscriptionCheckout(args) {
      const stripeAccount = requireAccount(args.stripeAccountId);
      const percent = Math.round(args.applicationFeePercent * 100) / 100;
      if (!(percent >= 0 && percent <= 100)) throw new Error("Application fee percent must be between 0 and 100.");
      const session = await client().checkout.sessions.create(
        {
          mode: "subscription",
          line_items: [{ price: args.priceId, quantity: 1 }],
          customer_email: args.customerEmail,
          client_reference_id: args.clientReferenceId,
          success_url: args.successUrl,
          cancel_url: args.cancelUrl,
          metadata: args.metadata,
          subscription_data: {
            ...(percent > 0 ? { application_fee_percent: percent } : {}),
            metadata: args.metadata,
            billing_mode: { type: "flexible" },
          },
          ...(args.locale ? { locale: args.locale as Stripe.Checkout.SessionCreateParams.Locale } : {}),
        },
        { stripeAccount, idempotencyKey: args.idempotencyKey },
      );
      if (!session.url) throw new Error("Stripe did not return a Checkout URL.");
      return { sessionId: session.id, url: session.url };
    },

    async getCheckoutSession({ stripeAccountId, sessionId }) {
      const session = await client().checkout.sessions.retrieve(sessionId, {}, { stripeAccount: requireAccount(stripeAccountId) });
      return checkoutInfoFromStripe(session);
    },

    async getSubscription({ stripeAccountId, subscriptionId }) {
      const sub = await client().subscriptions.retrieve(subscriptionId, {}, { stripeAccount: requireAccount(stripeAccountId) });
      return subscriptionInfoFromStripe(sub);
    },

    async getInvoice({ stripeAccountId, invoiceId }) {
      const stripeAccount = requireAccount(stripeAccountId);
      const stripe = client();
      const invoice = await stripe.invoices.retrieve(invoiceId, { expand: ["payments"] }, { stripeAccount });
      const info = invoiceInfoFromStripe(invoice);
      // A failed renewal's reason lives on its PaymentIntent, not the invoice.
      if (info.status === "open" && info.attemptCount > 0 && info.paymentIntentId) {
        try {
          const intent = await stripe.paymentIntents.retrieve(info.paymentIntentId, {}, { stripeAccount });
          if (intent.last_payment_error?.message) info.lastPaymentError = intent.last_payment_error.message;
        } catch (err) {
          if (!isFinalError(err)) throw err;
        }
      }
      return info;
    },

    async setCancelAtPeriodEnd({ stripeAccountId, subscriptionId, cancelAtPeriodEnd, idempotencyKey }) {
      const stripeAccount = requireAccount(stripeAccountId);
      const stripe = client();
      if (cancelAtPeriodEnd) {
        const sub = await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true }, { stripeAccount, idempotencyKey });
        return subscriptionInfoFromStripe(sub);
      }
      // Undo. Under billing_mode "flexible" a pending cancellation may be
      // recorded as `cancel_at` instead of `cancel_at_period_end`; Stripe
      // won't take both params in one request, so clear each one that is set.
      let sub = await stripe.subscriptions.retrieve(subscriptionId, {}, { stripeAccount });
      if (sub.cancel_at_period_end) {
        sub = await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: false }, { stripeAccount, idempotencyKey });
      }
      if (sub.cancel_at != null && sub.ended_at == null) {
        sub = await stripe.subscriptions.update(
          subscriptionId,
          { cancel_at: "" },
          { stripeAccount, idempotencyKey: `${idempotencyKey}-clear-cancel-at` },
        );
      }
      return subscriptionInfoFromStripe(sub);
    },

    async cancelSubscriptionNow({ stripeAccountId, subscriptionId, idempotencyKey }) {
      const stripeAccount = requireAccount(stripeAccountId);
      const stripe = client();
      try {
        const sub = await stripe.subscriptions.cancel(subscriptionId, { prorate: false, invoice_now: false }, { stripeAccount, idempotencyKey });
        return subscriptionInfoFromStripe(sub);
      } catch (err) {
        if (!isFinalError(err)) throw err;
        // Ended already (by an earlier call, the portal, or failed payments): report it as done.
        const sub = await stripe.subscriptions.retrieve(subscriptionId, {}, { stripeAccount });
        if (sub.status === "canceled" || sub.status === "incomplete_expired") return subscriptionInfoFromStripe(sub);
        throw err;
      }
    },

    async ensurePortalConfiguration({ stripeAccountId, existingId, businessName, returnUrl }) {
      const stripeAccount = requireAccount(stripeAccountId);
      const stripe = client();
      if (existingId) {
        try {
          const existing = await stripe.billingPortal.configurations.retrieve(existingId, {}, { stripeAccount });
          if (existing.active) return { configurationId: existing.id };
        } catch (err) {
          if (!isResourceMissing(err)) throw err;
        }
      }
      const created = await stripe.billingPortal.configurations.create(
        {
          business_profile: { headline: portalHeadline(businessName) },
          default_return_url: returnUrl,
          features: {
            payment_method_update: { enabled: true },
            subscription_cancel: { enabled: true, mode: "at_period_end" },
            invoice_history: { enabled: true },
            subscription_update: { enabled: false },
            // Tymo keeps the member's email; changing it in the portal would drift.
            customer_update: { enabled: false },
          },
          metadata: { managed_by: "tymo" },
        },
        { stripeAccount },
      );
      return { configurationId: created.id };
    },

    async createPortalSession({ stripeAccountId, customerId, returnUrl, configurationId }) {
      const session = await client().billingPortal.sessions.create(
        { customer: customerId, return_url: returnUrl, ...(configurationId ? { configuration: configurationId } : {}) },
        { stripeAccount: requireAccount(stripeAccountId) },
      );
      return { url: session.url };
    },
  };
}

function portalHeadline(businessName: string): string {
  const name = businessName.replace(/\s+/g, " ").trim();
  const headline = name ? `${name} membership` : "Your membership";
  return headline.length > 60 ? `${headline.slice(0, 59).trimEnd()}…` : headline;
}

function walletDomainResult(record: Stripe.PaymentMethodDomain): { ok: boolean; message?: string } {
  if (!record.enabled) return { ok: false, message: "The domain is registered but turned off in Stripe." };
  const problems: string[] = [];
  const wallets: [string, { status: string; status_details?: { error_message: string } } | undefined][] = [
    ["Apple Pay", record.apple_pay],
    ["Google Pay", record.google_pay],
  ];
  for (const [label, wallet] of wallets) {
    if (wallet && wallet.status !== "active") {
      problems.push(`${label} is not active yet${wallet.status_details?.error_message ? `: ${wallet.status_details.error_message}` : "."}`);
    }
  }
  return problems.length ? { ok: false, message: problems.join(" ") } : { ok: true };
}

/** Exposed for the webhook adapter (./stripe-events.ts). */
export { loadPaymentDetails };

export const stripePaymentProvider: PaymentProvider = createStripePaymentProvider(getStripe);

