/**
 * Payment-event builders and stub providers for ledger, finance and
 * reconciliation tests. Import after `vi.mock("server-only", ...)`.
 */
import { eq } from "drizzle-orm";
import type { Db } from "@tymo/db/client";
import { paymentTransactions } from "@tymo/db/schema";
import { fakePaymentProvider } from "@tymo/platform/payments/fake";
import type {
  ConnectedAccountStatus,
  DisputeInfo,
  PaymentDetails,
  PaymentEvent,
  PaymentProvider,
  PayoutInfo,
  RefundInfo,
} from "@tymo/platform/payments/types";

let seq = 0;
const nextId = (prefix: string) => `${prefix}_test_${Date.now().toString(36)}_${seq++}`;

export function paymentDetails(over: Partial<PaymentDetails> & { paymentIntentId: string }): PaymentDetails {
  return {
    status: "succeeded",
    currency: "usd",
    amountCents: 6000,
    amountCapturedCents: 6000,
    amountRefundedCents: 0,
    applicationFeeCents: 120,
    applicationFeeRefundedCents: 0,
    stripeFeeCents: 204,
    netCents: 5676,
    settlementCurrency: "usd",
    chargeId: `ch_for_${over.paymentIntentId}`,
    invoiceId: null,
    customerId: null,
    cardBrand: "visa",
    cardLast4: "4242",
    receiptUrl: null,
    failureCode: null,
    failureMessage: null,
    disputeStatus: null,
    description: "Test payment",
    metadata: {},
    createdAt: new Date("2026-12-01T15:00:00Z"),
    livemode: false,
    ...over,
  };
}

export function refundInfo(over: Partial<RefundInfo> & { refundId: string }): RefundInfo {
  return {
    paymentIntentId: null,
    chargeId: null,
    amountCents: 1000,
    currency: "usd",
    status: "succeeded",
    reason: null,
    failureReason: null,
    metadata: {},
    createdAt: new Date("2026-12-01T16:00:00Z"),
    ...over,
  };
}

export function disputeInfo(over: Partial<DisputeInfo> & { disputeId: string }): DisputeInfo {
  return {
    chargeId: null,
    paymentIntentId: null,
    amountCents: 6000,
    currency: "usd",
    reason: "fraudulent",
    status: "needs_response",
    evidenceDueBy: new Date("2026-12-10T23:59:59Z"),
    createdAt: new Date("2026-12-02T15:00:00Z"),
    ...over,
  };
}

export function payoutInfo(over: Partial<PayoutInfo> & { payoutId: string }): PayoutInfo {
  return {
    amountCents: 25_000,
    currency: "usd",
    status: "in_transit",
    arrivalDate: new Date("2026-12-04T00:00:00Z"),
    method: "standard",
    automatic: true,
    failureCode: null,
    failureMessage: null,
    createdAt: new Date("2026-12-02T00:00:00Z"),
    ...over,
  };
}

type Body =
  | { kind: "payment"; payment: PaymentDetails }
  | { kind: "refund"; refund: RefundInfo }
  | { kind: "dispute"; dispute: DisputeInfo }
  | { kind: "payout"; payout: PayoutInfo }
  | { kind: "account"; account: ConnectedAccountStatus & { accountId: string } };

/** A normalized provider event for the given connected account. */
export function event(body: Body, opts: { accountId: string | null; observedAt: Date; eventId?: string; sourceType?: string }): PaymentEvent {
  return {
    eventId: opts.eventId ?? nextId("evt"),
    sourceType: opts.sourceType ?? `${body.kind}.test`,
    accountId: opts.accountId,
    observedAt: opts.observedAt,
    livemode: false,
    ...body,
  } as PaymentEvent;
}

/** A provider that looks like Stripe to the engine but delegates to the fake unless overridden. */
export function stubStripeProvider(overrides: Partial<PaymentProvider> = {}): PaymentProvider {
  return { ...fakePaymentProvider, mode: "stripe", ...overrides } as PaymentProvider;
}

export async function ledgerRow(db: Db, paymentIntentId: string) {
  const [row] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.stripePaymentIntentId, paymentIntentId));
  return row;
}

export { nextId };
