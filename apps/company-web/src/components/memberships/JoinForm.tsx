"use client";

import Link from "next/link";
import { useActionState, useEffect, useState, type FormEvent } from "react";
import { CheckboxField, Notice, TextField, buttonClass } from "@tymo/ui";
import { formatPhone } from "@tymo/shared/format";
import { ArrowRight, Lock } from "../booking/icons";
import { StepFrame } from "../booking/StepChrome";
import { SummaryBar, barButtonClass } from "../booking/SummaryBar";
import type { JoinState } from "./action-types";
import { validateJoin, type JoinErrors, type JoinValues } from "./copy";

const FIELD_IDS: Record<keyof JoinValues, string> = {
  name: "join-name",
  phone: "join-phone",
  email: "join-email",
  acceptTerms: "join-consent",
};
const ORDER: (keyof JoinValues)[] = ["name", "phone", "email", "acceptTerms"];

function focusFirst(errors: JoinErrors) {
  const key = ORDER.find((k) => errors[k]);
  if (key) document.getElementById(FIELD_IDS[key])?.focus();
}

/** Join a plan: name, mobile, email, and the required recurring-charge consent. */
export function JoinForm({
  action,
  initial,
  plan,
  consent,
  plansHref,
}: {
  action: (prev: JoinState, data: FormData) => Promise<JoinState>;
  initial: Omit<JoinValues, "acceptTerms">;
  plan: { name: string; amount: string; renewLine: string; chargeNote: string };
  consent: string;
  plansHref: string;
}) {
  const [state, formAction, pending] = useActionState(action, {
    fieldErrors: {},
    error: null,
    planUnavailable: false,
    attempt: 0,
  });
  const [values, setValues] = useState<JoinValues>({ ...initial, acceptTerms: false });
  const [clientErrors, setClientErrors] = useState<JoinErrors>({});
  const [edited, setEdited] = useState<{ attempt: number; keys: string[] }>({ attempt: 0, keys: [] });

  // Server errors stay until the renter edits that field.
  const serverErrors: JoinErrors = Object.fromEntries(
    Object.entries(state.fieldErrors).filter(([k]) => !(edited.attempt === state.attempt && edited.keys.includes(k))),
  );
  const errors: JoinErrors = { ...serverErrors, ...clientErrors };

  useEffect(() => {
    if (state.attempt === 0) return;
    if (Object.keys(state.fieldErrors).length) focusFirst(state.fieldErrors);
    else if (state.error) document.getElementById("join-error")?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [state]);

  const set = <K extends keyof JoinValues>(key: K, value: JoinValues[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setClientErrors((e) => ({ ...e, [key]: undefined }));
    setEdited((prev) => ({
      attempt: state.attempt,
      keys: prev.attempt === state.attempt ? [...prev.keys, key] : [key],
    }));
  };

  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    if (pending) {
      e.preventDefault();
      return;
    }
    const found = validateJoin(values);
    if (Object.keys(found).length) {
      e.preventDefault();
      setClientErrors(found);
      focusFirst(found);
      return;
    }
    setClientErrors({});
  };

  return (
    <form action={formAction} onSubmit={onSubmit} noValidate>
      <StepFrame
        aside={
          <SummaryBar
            label="Your membership"
            title={plan.name}
            when={plan.renewLine}
            price={plan.amount}
            priceNote={plan.chargeNote}
            action={
              <button
                type="submit"
                disabled={state.planUnavailable}
                aria-disabled={pending || undefined}
                className={buttonClass({ variant: "accent", size: "md" }, barButtonClass)}
              >
                {pending ? "Opening..." : "Go to payment"}
                {pending ? null : <ArrowRight className="h-[18px] w-[18px]" />}
              </button>
            }
          />
        }
      >
        <div className="max-w-xl space-y-5">
          {state.error ? (
            <Notice
              id="join-error"
              tone="danger"
              live="assertive"
              actions={
                state.planUnavailable ? (
                  <Link href={plansHref} className={buttonClass({ variant: "ink", size: "md" })}>
                    See plans
                  </Link>
                ) : null
              }
            >
              {state.error}
            </Notice>
          ) : null}

          <TextField
            id={FIELD_IDS.name}
            name="name"
            label="Your name"
            autoComplete="name"
            maxLength={120}
            value={values.name}
            onChange={(e) => set("name", e.currentTarget.value)}
            error={errors.name}
            required
          />
          <TextField
            id={FIELD_IDS.phone}
            name="phone"
            label="Mobile number"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            hint="The front desk calls this number about your membership."
            value={values.phone}
            onChange={(e) => set("phone", e.currentTarget.value)}
            onBlur={(e) => {
              const phone = formatPhone(e.currentTarget.value);
              setValues((v) => ({ ...v, phone }));
            }}
            error={errors.phone}
            required
          />
          <TextField
            id={FIELD_IDS.email}
            name="email"
            label="Email"
            type="email"
            inputMode="email"
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={254}
            hint="Receipts and billing notices go here."
            value={values.email}
            onChange={(e) => set("email", e.currentTarget.value)}
            error={errors.email}
            required
          />

          <div className="rounded-2xl border border-line bg-white p-4">
            <CheckboxField
              id={FIELD_IDS.acceptTerms}
              name="acceptTerms"
              checked={values.acceptTerms}
              onChange={(e) => set("acceptTerms", e.currentTarget.checked)}
              label={consent}
              error={errors.acceptTerms}
            />
          </div>

          <p className="flex items-start gap-2 text-[14px] leading-snug text-muted">
            <Lock className="mt-0.5 h-4 w-4 shrink-0" />
            Next, you&apos;ll enter your card on a secure payment page. You aren&apos;t charged until you pay there.
          </p>
        </div>
      </StepFrame>
    </form>
  );
}
