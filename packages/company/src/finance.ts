import "server-only";
import type {
  ConnectStatusView,
  DisputeListItem,
  FinanceActionResult,
  FinancePeriodInput,
  FinanceSummary,
  PayoutListItem,
  RefundInput,
  TransactionDetail,
  TransactionFilters,
  TransactionPage,
} from "@tymo/shared/payments";
import type { StaffContext } from "@tymo/shared/types";

/**
 * Facility finance API for the staff app (STUB signatures; the ledger agent
 * implements them). Every function runs inside withTenant(ctx.tenantId) and
 * checks financial permissions server-side with can() from
 * @tymo/platform/auth/permissions: finance.view (owner) for reads,
 * finance.export, finance.refund_partial (refunds outside a booking cancel),
 * finance.reconcile. Money is integer minor units in the facility currency.
 */

const notYet = (name: string): never => {
  throw new Error(`finance.${name} is not implemented yet`);
};

/** Dashboard numbers for a period (default this month in the facility time zone). Requires finance.view. */
export async function getFinanceSummary(ctx: StaffContext, period: FinancePeriodInput = {}): Promise<FinanceSummary> {
  void ctx;
  void period;
  return notYet("getFinanceSummary");
}

/** Searchable, filterable, paginated ledger. Requires finance.view. */
export async function listTransactions(ctx: StaffContext, filters: TransactionFilters = {}): Promise<TransactionPage> {
  void ctx;
  void filters;
  return notYet("listTransactions");
}

/** One payment with fees, refunds and disputes; null when missing or another facility's. Requires finance.view. */
export async function getTransaction(ctx: StaffContext, transactionId: string): Promise<TransactionDetail | null> {
  void ctx;
  void transactionId;
  return notYet("getTransaction");
}

/**
 * Refund a membership payment (full or partial). Booking payments refund
 * through the booking Cancel flow. Requires finance.refund_partial (owner).
 * Idempotent per (transaction, amount, attempt window).
 */
export async function refundTransaction(ctx: StaffContext, input: RefundInput): Promise<FinanceActionResult> {
  void ctx;
  void input;
  return notYet("refundTransaction");
}

/** CSV of the filtered ledger (all pages). Requires finance.export. */
export async function exportTransactionsCsv(
  ctx: StaffContext,
  filters: TransactionFilters = {},
): Promise<{ filename: string; csv: string }> {
  void ctx;
  void filters;
  return notYet("exportTransactionsCsv");
}

/** Payout history, newest first. Requires finance.view. */
export async function listPayouts(ctx: StaffContext, opts: { limit?: number } = {}): Promise<PayoutListItem[]> {
  void ctx;
  void opts;
  return notYet("listPayouts");
}

/** Disputes, newest first. Requires finance.view. */
export async function listDisputes(ctx: StaffContext, opts: { openOnly?: boolean } = {}): Promise<DisputeListItem[]> {
  void ctx;
  void opts;
  return notYet("listDisputes");
}

/** Connect onboarding and verification status in words. Any staff may read it; only owners act on it. */
export async function getConnectStatus(ctx: StaffContext): Promise<ConnectStatusView> {
  void ctx;
  return notYet("getConnectStatus");
}

/** Reconcile this facility's ledger and payouts with Stripe now. Requires finance.reconcile. */
export async function syncWithStripe(ctx: StaffContext): Promise<FinanceActionResult> {
  void ctx;
  return notYet("syncWithStripe");
}
