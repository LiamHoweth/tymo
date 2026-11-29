"use client";

import { useActionState, useEffect, useRef, useState, type FormEvent } from "react";
import { Notice, TextField, buttonClass } from "@tymo/ui";
import { cn } from "@tymo/shared/cn";
import { cardDigits, groupCard } from "../booking/validate";
import { Lock } from "../booking/icons";
import type { FakePayState } from "../memberships/action-types";
import { TEST_CARDS } from "../memberships/copy";

const AUTH_FAILED_COPY = "Authentication failed, so the payment didn't go through. You haven't been charged. Try again or use another card.";

/**
 * Demo hosted checkout: a test card number, visible test-card hints, and an
 * "Authenticate this payment" step for the authentication test card. The
 * server decides every outcome; this form only shows what it says.
 */
export function FakeCheckoutForm({
  action,
  email,
  payLabel,
}: {
  action: (prev: FakePayState, data: FormData) => Promise<FakePayState>;
  email: string;
  payLabel: string;
}) {
  const [state, formAction, pending] = useActionState(action, {
    error: null,
    fieldError: null,
    needsAction: false,
    attempt: 0,
  });
  const [number, setNumber] = useState("");
  const [clientError, setClientError] = useState<string | null>(null);
  // Which server answer the renter has moved past (edited the number, or failed authentication).
  const [dismissed, setDismissed] = useState(0);
  const [authFailedAt, setAuthFailedAt] = useState<number | null>(null);
  const authRef = useRef<HTMLElement>(null);

  const current = dismissed !== state.attempt;
  const authOpen = state.needsAction && current;
  const fieldError = clientError ?? (current ? state.fieldError : null);
  const error = authFailedAt === state.attempt ? AUTH_FAILED_COPY : current ? state.error : null;

  useEffect(() => {
    if (authOpen) authRef.current?.focus();
  }, [authOpen]);

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    if (pending) {
      e.preventDefault();
      return;
    }
    if (cardDigits(number).length !== 16) {
      e.preventDefault();
      setClientError("Enter the 16-digit card number.");
      document.getElementById("pay-card")?.focus();
      return;
    }
    setClientError(null);
    setAuthFailedAt(null);
  };

  const setCard = (digits: string) => {
    setNumber(groupCard(cardDigits(digits)));
    setClientError(null);
    setDismissed(state.attempt);
    setAuthFailedAt(null);
  };

  if (authOpen) {
    return (
      <form action={formAction} onSubmit={onSubmit}>
        <input type="hidden" name="cardNumber" value={cardDigits(number)} />
        <input type="hidden" name="authenticated" value="1" />
        <section
          ref={authRef}
          tabIndex={-1}
          aria-labelledby="auth-title"
          aria-describedby="auth-body"
          className="rounded-2xl border border-line bg-white p-5 outline-none sm:p-6"
        >
          <p className="kicker text-muted">Your bank</p>
          <h2 id="auth-title" className="mt-2 text-[20px] font-bold leading-tight text-text">
            Authenticate this payment
          </h2>
          <p id="auth-body" className="mt-2 text-[15px] leading-relaxed text-muted">
            Your bank wants to confirm it&apos;s you before it approves this payment. A real bank would ask for a code
            or an approval in its app here. In this demo, pick what happens.
          </p>
          <div className="mt-5 flex flex-col gap-2 sm:flex-row">
            <button
              type="submit"
              aria-disabled={pending || undefined}
              className={buttonClass({ variant: "ink", size: "md", block: true })}
            >
              {pending ? "Confirming..." : "Complete authentication"}
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                setDismissed(state.attempt);
                setAuthFailedAt(state.attempt);
              }}
              className={buttonClass({ variant: "ghost", size: "md", block: true })}
            >
              Fail authentication
            </button>
          </div>
        </section>
      </form>
    );
  }

  return (
    <form action={formAction} onSubmit={onSubmit} noValidate className="space-y-5">
      {error ? (
        <Notice tone="danger" live="assertive">
          {error}
        </Notice>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <p className="text-[13px] font-semibold text-text">Email</p>
        <p className="flex min-h-12 items-center break-all rounded-xl bg-paper px-4 text-[16px] text-text">{email}</p>
      </div>

      <TextField
        id="pay-card"
        name="cardNumber"
        label="Card number"
        inputMode="numeric"
        // Test numbers only: don't invite the browser to fill in a real saved card.
        autoComplete="off"
        placeholder="4242 4242 4242 4242"
        hint="Use a test card below. Don't enter a real card."
        value={number}
        onChange={(e) => {
          setNumber(groupCard(cardDigits(e.currentTarget.value)));
          setClientError(null);
          setDismissed(state.attempt);
          setAuthFailedAt(null);
        }}
        error={fieldError}
        className="[&_input]:tabular-nums [&_input]:tracking-[0.04em]"
      />

      <fieldset>
        <legend className="mb-2 text-[13px] font-semibold text-text">Test cards (tap to use)</legend>
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-white">
          {TEST_CARDS.map((card) => {
            const selected = cardDigits(number) === card.number;
            return (
              <li key={card.number}>
                <button
                  type="button"
                  onClick={() => setCard(card.number)}
                  aria-pressed={selected}
                  className={cn(
                    "flex min-h-12 w-full flex-wrap items-center justify-between gap-x-4 gap-y-0.5 px-4 py-2.5 text-left",
                    "transition-colors hover:bg-paper",
                    selected && "bg-paper",
                  )}
                >
                  <span className="font-semibold tabular-nums tracking-[0.04em] text-text">{groupCard(card.number)}</span>
                  <span className="text-[14px] text-muted">{card.outcome}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </fieldset>

      <button
        type="submit"
        aria-disabled={pending || undefined}
        className={buttonClass({ variant: "ink", size: "lg", block: true })}
      >
        {pending ? "Processing..." : `Pay ${payLabel}`}
      </button>
      <p className="flex items-center justify-center gap-2 text-[13px] text-muted">
        <Lock className="h-4 w-4" />
        Demo only. No card is charged and no money moves.
      </p>
    </form>
  );
}
