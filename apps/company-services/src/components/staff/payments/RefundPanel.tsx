"use client";

import { useActionState, useState } from "react";
import type { FinanceActionResult } from "@tymo/shared/payments";
import { formatMoney } from "@tymo/shared/money";
import { cn } from "@tymo/shared/cn";
import { Button, Sheet } from "@tymo/ui";
import { TextAreaField } from "@tymo/ui/TextAreaField";
import { useStaff } from "../StaffProvider";
import { currencyCode, parseRefundAmount } from "./model";

type Mode = "full" | "partial";
type RefundAction = (prev: FinanceActionResult | null, form: FormData) => Promise<FinanceActionResult>;

/**
 * Owner refund on a payment's page: a dark panel with the refundable
 * amount, then a sheet that asks full or part, and a confirm step that
 * states the exact amount and that it can't be undone.
 */
export function RefundPanel({
  transactionId,
  refundableCents,
  currency,
  cardLabel,
  customerFirstName,
  refundAction,
}: {
  transactionId: string;
  refundableCents: number;
  currency: string;
  cardLabel: string | null;
  customerFirstName: string | null;
  refundAction: RefundAction;
}) {
  const { toast, online } = useStaff();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<"edit" | "confirm">("edit");
  const [mode, setMode] = useState<Mode>("full");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const left = formatMoney(refundableCents, currency);
  const parsed = parseRefundAmount({ mode, amountText: amount, currency, refundableCents });
  const confirmCents = parsed.ok ? parsed.cents : 0;
  const confirmMoney = formatMoney(confirmCents, currency);
  const card = cardLabel ?? "the card it came from";
  const who = customerFirstName ? `${customerFirstName}'s` : "the customer's";

  function reset() {
    setOpen(false);
    setStep("edit");
    setMode("full");
    setAmount("");
    setReason("");
    setError(null);
  }

  const [, formAction, pending] = useActionState<FinanceActionResult | null, FormData>(async (prev, form) => {
    try {
      const result = await refundAction(prev, form);
      if (result.ok) {
        toast(result.message || `Refunded ${confirmMoney}.`, "ok");
        reset();
      } else {
        setError(result.message || "The refund didn't go through. Try again.");
      }
      return result;
    } catch {
      const message = "No connection. We couldn't confirm the refund. Refresh the page to check the payment before you try again.";
      setError(message);
      return { ok: false, error: "unavailable", message };
    }
  }, null);

  function review() {
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    setError(null);
    setStep("confirm");
  }

  return (
    <section aria-label="Refund" className="ink-card rounded-card p-5 sm:p-6">
      <p className="kicker text-white/60">Refund</p>
      <p className="mt-2 text-[28px] font-bold leading-none tabular-nums">{left}</p>
      <p className="mt-1.5 text-[14.5px] leading-snug text-white/70">Left to refund. It goes back to {card}.</p>
      <Button variant="ghostDark" block className="mt-5" disabled={!online} onClick={() => setOpen(true)}>
        Refund payment
      </Button>

      <Sheet open={open} onClose={reset} title={step === "edit" ? "Refund this payment" : `Refund ${confirmMoney}?`}>
        {step === "edit" ? (
          <div className="flex flex-col gap-5">
            <fieldset>
              <legend className="mb-2 text-[13px] font-semibold text-text">How much</legend>
              <div className="flex flex-col gap-2">
                {(
                  [
                    ["full", `Full refund, ${left}`],
                    ["partial", "Part refund"],
                  ] as const
                ).map(([value, label]) => (
                  <div
                    key={value}
                    className={cn("rounded-xl border-[1.5px] transition-colors", mode === value ? "border-ink bg-paper" : "border-line")}
                  >
                    <label className="flex min-h-12 cursor-pointer items-center gap-3 px-4 text-[15px] font-medium">
                      <input
                        type="radio"
                        name="refund-mode"
                        value={value}
                        checked={mode === value}
                        onChange={() => {
                          setMode(value);
                          setError(null);
                        }}
                        className="h-5 w-5 accent-[var(--ink)]"
                      />
                      {label}
                    </label>
                    {value === "partial" && mode === "partial" ? (
                      <div className="px-4 pb-3.5 pl-12">
                        <label htmlFor="refund-amount" className="sr-only">
                          Amount to refund in {currencyCode(currency)}
                        </label>
                        <div className="relative max-w-[12rem]">
                          <input
                            id="refund-amount"
                            inputMode="decimal"
                            autoComplete="off"
                            placeholder="0.00"
                            value={amount}
                            aria-describedby="refund-amount-hint"
                            onChange={(e) => {
                              setAmount(e.target.value);
                              setError(null);
                            }}
                            className="h-12 w-full rounded-xl border-[1.5px] border-line bg-white pl-4 pr-14 text-[16px] tabular-nums outline-none focus:border-brand"
                          />
                          <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-[13px] font-semibold text-muted">
                            {currencyCode(currency)}
                          </span>
                        </div>
                        <p id="refund-amount-hint" className="mt-1.5 text-[13px] text-muted">
                          Up to {left}
                        </p>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </fieldset>

            <TextAreaField
              label="Reason"
              optional
              hint="Saved with the refund for your records."
              placeholder="Example: Charged twice for the same month."
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
            />

            {error ? (
              <p role="alert" className="text-[14px] font-medium text-danger">
                {error}
              </p>
            ) : null}

            <div className="flex flex-col gap-2">
              <Button variant="ink" block onClick={review}>
                Review refund
              </Button>
              <Button variant="ghost" block onClick={reset}>
                Don&apos;t refund
              </Button>
            </div>
          </div>
        ) : (
          <form action={formAction} className="flex flex-col gap-5">
            <input type="hidden" name="transactionId" value={transactionId} />
            <input type="hidden" name="mode" value={mode} />
            <input type="hidden" name="amount" value={mode === "partial" ? amount : ""} />
            <input type="hidden" name="reason" value={reason} />
            <input type="hidden" name="confirmedCents" value={String(confirmCents)} />

            <div className="rounded-xl border-[1.5px] border-ink bg-paper px-4 py-3.5">
              <p className="text-[15px] font-semibold text-ink">
                {confirmMoney} back to {card}
              </p>
              {confirmCents < refundableCents ? (
                <p className="mt-0.5 text-[13.5px] tabular-nums text-muted">
                  {formatMoney(refundableCents - confirmCents, currency)} stays on the payment.
                </p>
              ) : null}
              {reason.trim() ? <p className="mt-1.5 text-[13.5px] leading-snug text-text">&ldquo;{reason.trim()}&rdquo;</p> : null}
            </div>
            <p className="-mt-1 text-[14.5px] leading-snug text-text">
              <span className="font-semibold">This can&apos;t be undone.</span> The money reaches {who} card in 5 to 10 business days.
            </p>

            {error ? (
              <p role="alert" className="text-[14px] font-medium text-danger">
                {error}
              </p>
            ) : null}

            <div className="flex flex-col gap-2">
              <Button type="submit" variant="ink" block disabled={pending || !online}>
                {pending ? "Refunding…" : `Refund ${confirmMoney}`}
              </Button>
              <Button
                variant="ghost"
                block
                disabled={pending}
                onClick={() => {
                  setError(null);
                  setStep("edit");
                }}
              >
                Go back
              </Button>
            </div>
          </form>
        )}
      </Sheet>
    </section>
  );
}
