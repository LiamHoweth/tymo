import "server-only";
import { env, fakePaymentsBlockedReason } from "@tymo/shared/env";
import { fakePaymentProvider } from "./fake";
import type { PaymentProvider } from "./types";

export type { PaymentProvider } from "./types";
export { applicationFeeCents, applicationFeeRefundCents, estimatedStripeFeeCents } from "./fees";

let override: PaymentProvider | null = null;

/** Thrown when payments are not configured on a production service (see fakePaymentsBlockedReason). */
export class PaymentsNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaymentsNotConfiguredError";
  }
}

/**
 * The active provider: Stripe when PAYMENTS_MODE=stripe (or a secret key is
 * set), else the fake — which production only allows on purpose.
 */
export async function getPaymentProvider(): Promise<PaymentProvider> {
  if (override) return override;
  if (env.paymentsMode === "stripe") {
    const { stripePaymentProvider } = await import("./stripe");
    return stripePaymentProvider;
  }
  const blocked = fakePaymentsBlockedReason();
  if (blocked) {
    console.error(`[payments] ${blocked}`);
    throw new PaymentsNotConfiguredError(blocked);
  }
  return fakePaymentProvider;
}

/** Tests only. */
export function setPaymentProviderForTests(provider: PaymentProvider | null) {
  override = provider;
}
