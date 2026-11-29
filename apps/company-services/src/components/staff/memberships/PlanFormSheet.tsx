"use client";

import { useActionState, useState } from "react";
import type { MembershipPlanView } from "@tymo/shared/payments";
import { minorToDecimalString } from "@tymo/shared/money";
import { Button, Sheet, TextField } from "@tymo/ui";
import { SelectField } from "@tymo/ui/SelectField";
import { TextAreaField } from "@tymo/ui/TextAreaField";
import { useStaff } from "../StaffProvider";
import { PlusIcon } from "../icons";
import { currencyCode } from "../payments/model";
import { INTERVALS, parsePlanForm, planPricePreview, type PlanFormState } from "./model";

type SaveAction = (prev: PlanFormState, form: FormData) => Promise<PlanFormState>;

/**
 * Owner: create a plan, or edit one. Checks the fields here first for
 * quick messages; the server parses again and the engine has the last word.
 */
export function PlanFormSheet({
  plan,
  currency,
  saveAction,
  triggerVariant = "ghost",
}: {
  /** Set to edit; leave out to create. */
  plan?: MembershipPlanView;
  currency: string;
  saveAction: SaveAction;
  triggerVariant?: "ghost" | "ink";
}) {
  const { toast, online } = useStaff();
  const editing = Boolean(plan);
  const cur = plan?.currency ?? currency;
  const initial = {
    name: plan?.name ?? "",
    description: plan?.description ?? "",
    price: plan ? minorToDecimalString(plan.priceCents, cur) : "",
    interval: plan?.interval ?? "month",
    intervalCount: String(plan?.intervalCount ?? 1),
  };
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState(initial);
  const [shown, setShown] = useState<PlanFormState>(null);

  function close() {
    setOpen(false);
    setShown(null);
    setFields(initial);
  }

  const [, formAction, pending] = useActionState<PlanFormState, FormData>(async (prev, form) => {
    // Quick check in the browser; the server repeats it.
    const local = parsePlanForm(fields, cur);
    if (!local.ok) {
      const state = { ok: false, message: local.message, fieldErrors: local.fieldErrors };
      setShown(state);
      return state;
    }
    try {
      const result = await saveAction(prev, form);
      if (result?.ok) {
        toast(result.message || (editing ? "Plan saved." : "Plan created."), "ok");
        close();
      } else {
        setShown(result);
      }
      return result;
    } catch {
      const state = { ok: false, message: "No connection. The plan wasn't saved. Try again." };
      setShown(state);
      return state;
    }
  }, null);

  const errors = shown?.fieldErrors ?? {};
  const interval = INTERVALS.find((i) => i.value === fields.interval) ?? INTERVALS[1];
  const preview = planPricePreview(fields.price, cur, fields.interval, fields.intervalCount);
  const set = (key: keyof typeof fields) => (e: { target: { value: string } }) => setFields((f) => ({ ...f, [key]: e.target.value }));

  return (
    <>
      <Button
        variant={triggerVariant}
        size="sm"
        className="min-h-11 px-4"
        onClick={() => {
          // Start from the plan as it is now (it may have changed since the last edit).
          setFields(initial);
          setOpen(true);
        }}
      >
        {editing ? (
          <>
            Edit<span className="sr-only"> {plan?.name}</span>
          </>
        ) : (
          <>
            <PlusIcon className="h-4 w-4" />
            New plan
          </>
        )}
      </Button>

      <Sheet open={open} onClose={close} title={editing ? `Edit ${plan?.name}` : "New plan"}>
        <form action={formAction} noValidate className="flex flex-col gap-4">
          {plan ? <input type="hidden" name="planId" value={plan.id} /> : null}
          <TextField
            label="Name"
            name="name"
            autoComplete="off"
            maxLength={80}
            placeholder="Adult monthly"
            value={fields.name}
            onChange={set("name")}
            error={errors.name}
          />
          <TextAreaField
            label="Description"
            name="description"
            optional
            rows={2}
            maxLength={500}
            placeholder="Unlimited open play and 10% off field rentals."
            value={fields.description}
            onChange={set("description")}
            error={errors.description}
          />
          <TextField
            label={`Price (${currencyCode(cur)})`}
            name="price"
            inputMode="decimal"
            autoComplete="off"
            placeholder="49.00"
            value={fields.price}
            onChange={set("price")}
            error={errors.price}
            hint={preview ? `Members pay ${preview}.` : "What members pay each time it renews."}
          />
          <div className="grid grid-cols-2 gap-3">
            <SelectField label="Renews every" name="interval" value={fields.interval} onChange={set("interval")} error={errors.interval}>
              {INTERVALS.map((i) => (
                <option key={i.value} value={i.value}>
                  {i.label}
                </option>
              ))}
            </SelectField>
            <TextField
              label={`How many ${interval.label.toLowerCase()}s`}
              name="intervalCount"
              type="number"
              inputMode="numeric"
              min={1}
              max={interval.max}
              value={fields.intervalCount}
              onChange={set("intervalCount")}
              error={errors.intervalCount}
            />
          </div>
          {editing ? (
            <p className="text-[13.5px] leading-snug text-muted">
              A new price or schedule applies to people who join from now on. Current members keep what they signed up for.
            </p>
          ) : null}

          {shown && !shown.ok && !shown.fieldErrors ? (
            <p role="alert" className="text-[14px] font-medium text-danger">
              {shown.message}
            </p>
          ) : null}

          <div className="mt-1 flex flex-col gap-2">
            <Button type="submit" variant="ink" block disabled={pending || !online}>
              {pending ? "Saving…" : editing ? "Save plan" : "Create plan"}
            </Button>
            <Button variant="ghost" block onClick={close} disabled={pending}>
              {editing ? "Keep it as is" : "Don't create"}
            </Button>
          </div>
        </form>
      </Sheet>
    </>
  );
}
