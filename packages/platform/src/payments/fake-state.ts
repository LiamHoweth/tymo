import type {
  BillingInterval,
  CheckoutSessionInfo,
  HoldInfo,
  InvoiceInfo,
  PayoutInfo,
  RefundStatus,
  SubscriptionInfo,
} from "./types";

/**
 * In-memory state for the fake payment provider (./fake.ts holds and
 * ledger, ./fake-billing.ts memberships). Lives on globalThis so it
 * survives Next.js hot reloads; cleared by resetFakePayments(). Each app
 * process has its own copy, so fake code must tolerate ids it has never
 * seen (another process or a restart created them).
 */
export interface FakeIntent {
  id: string;
  amountCents: number;
  status: HoldInfo["status"];
  cardBrand: string | null;
  cardLast4: string | null;
  captureBefore: string | null;
  declineMessage: string | null;
  refundedCents: number;
  // Ledger fields (optional so older call sites keep working).
  currency?: string;
  captureMethod?: "manual" | "automatic";
  applicationFeeCents?: number | null;
  applicationFeeRefundedCents?: number;
  chargeId?: string | null;
  invoiceId?: string | null;
  customerId?: string | null;
  description?: string | null;
  metadata?: Record<string, string>;
  disputeStatus?: string | null;
  failureCode?: string | null;
  createdAt?: Date;
}

export interface FakeRefund {
  id: string;
  paymentIntentId: string;
  amountCents: number;
  currency: string;
  status: RefundStatus;
  metadata: Record<string, string>;
  createdAt: Date;
}

export interface FakePrice {
  id: string;
  productId: string;
  planId: string;
  tenantId: string;
  unitAmountCents: number;
  currency: string;
  interval: BillingInterval;
  intervalCount: number;
  active: boolean;
}

export interface FakeSession extends CheckoutSessionInfo {
  accountId: string | null;
  priceId: string;
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
  applicationFeePercent: number;
}

export interface FakeState {
  intents: Map<string, FakeIntent>;
  refunds: Map<string, FakeRefund>;
  prices: Map<string, FakePrice>;
  sessions: Map<string, FakeSession>;
  subscriptions: Map<string, SubscriptionInfo & { accountId: string | null }>;
  invoices: Map<string, InvoiceInfo & { accountId: string | null }>;
  payouts: Map<string, PayoutInfo & { accountId: string | null }>;
  /** Idempotency: key -> first result. */
  idem: Map<string, unknown>;
  counter: number;
}

const g = globalThis as Record<string, unknown>;

export const fakeState: FakeState = (g.__tymoFakeState ??= {
  intents: ((g.__tymoFakePayments as Map<string, FakeIntent>) ??= new Map()),
  refunds: new Map(),
  prices: new Map(),
  sessions: new Map(),
  subscriptions: new Map(),
  invoices: new Map(),
  payouts: new Map(),
  idem: ((g.__tymoFakeIdem as Map<string, unknown>) ??= new Map()),
  counter: 0,
}) as FakeState;

/** "pi_fake_lz3k9a0" style ids, unique per process. */
export function fakeId(prefix: string): string {
  return `${prefix}_fake_${Date.now().toString(36)}${(fakeState.counter++).toString(36)}`;
}

/** Return the first result for an idempotency key (like Stripe's Idempotency-Key). */
export function fakeOnce<T>(key: string, fn: () => T): T {
  if (fakeState.idem.has(key)) return fakeState.idem.get(key) as T;
  const result = fn();
  fakeState.idem.set(key, result);
  return result;
}

/** Wipe every fake object (tests). */
export function clearFakeState(): void {
  fakeState.intents.clear();
  fakeState.refunds.clear();
  fakeState.prices.clear();
  fakeState.sessions.clear();
  fakeState.subscriptions.clear();
  fakeState.invoices.clear();
  fakeState.payouts.clear();
  fakeState.idem.clear();
}
