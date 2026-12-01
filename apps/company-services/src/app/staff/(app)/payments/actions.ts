"use server";

import { unstable_rethrow } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { FinanceActionResult } from "@tymo/shared/payments";
import { formatMoney } from "@tymo/shared/money";
import { requireStaff } from "@tymo/platform/auth/remote";
import { can } from "@tymo/platform/auth/permissions";
import { getTransaction, refundTransaction, syncWithStripe } from "@tymo/company/remote/finance";
import { parseRefundAmount } from "@/components/staff/payments/model";

const transactionId = z.string().trim().min(1).max(100);
const reason = z.string().trim().max(500);

/** Payments numbers feed the overview, the ledger and member pages. */
function refreshFinance() {
  revalidatePath("/staff/payments", "layout");
  revalidatePath("/staff/memberships", "layout");
}

/** Owner: check Tymo's records against Stripe now. */
export async function syncWithStripeAction(): Promise<FinanceActionResult> {
  const session = await requireStaff();
  if (!can(session.role, "finance.reconcile")) {
    return { ok: false, error: "forbidden", message: "Only the owner can sync with Stripe." };
  }
  try {
    const result = await syncWithStripe(session);
    refreshFinance();
    return result;
  } catch (err) {
    unstable_rethrow(err);
    console.error("[payments] sync with Stripe failed", err);
    return { ok: false, error: "unavailable", message: "Couldn't reach Stripe. Nothing changed. Try again in a minute." };
  }
}

/**
 * Owner: refund a payment in full or in part. The amount is typed text,
 * parsed here in the payment's own currency (never trusted from the
 * browser as cents), and must match the amount the owner confirmed.
 */
export async function refundAction(_prev: FinanceActionResult | null, form: FormData): Promise<FinanceActionResult> {
  const session = await requireStaff();
  if (!can(session.role, "finance.refund_partial")) {
    return { ok: false, error: "forbidden", message: "Only the owner can refund a payment here." };
  }
  const id = transactionId.safeParse(form.get("transactionId"));
  const why = reason.safeParse(form.get("reason") ?? "");
  if (!id.success) return { ok: false, error: "invalid", message: "That payment couldn't be found. Refresh and try again." };
  if (!why.success) return { ok: false, error: "invalid", message: "Keep the reason under 500 characters." };

  try {
    const tx = await getTransaction(session, id.data);
    if (!tx) return { ok: false, error: "not_found", message: "That payment couldn't be found. Refresh and try again." };
    if (!tx.canRefund) {
      return { ok: false, error: "forbidden", message: tx.refundNote ?? "This payment can't be refunded here." };
    }

    const parsed = parseRefundAmount({
      mode: String(form.get("mode") ?? ""),
      amountText: String(form.get("amount") ?? ""),
      currency: tx.currency,
      refundableCents: tx.refundableCents,
    });
    if (!parsed.ok) return { ok: false, error: "invalid", message: parsed.message };

    // Refund exactly what the owner saw on the confirm step. If another
    // refund landed in between, stop and show the new amount instead.
    const confirmed = Number(form.get("confirmedCents"));
    if (!Number.isSafeInteger(confirmed) || confirmed !== parsed.cents) {
      return {
        ok: false,
        error: "conflict",
        message: `This payment changed. ${formatMoney(tx.refundableCents, tx.currency)} is left to refund. Check the amount and try again.`,
      };
    }

    const result = await refundTransaction(session, {
      transactionId: tx.id,
      amount: parsed.amount,
      reason: why.data || undefined,
    });
    refreshFinance();
    return result;
  } catch (err) {
    unstable_rethrow(err);
    console.error("[payments] refund failed", err);
    return {
      ok: false,
      error: "unavailable",
      message: "We couldn't confirm the refund. Refresh the page to check the payment before you try again.",
    };
  }
}
