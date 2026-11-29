"use client";

import { useActionState } from "react";
import type { FinanceActionResult } from "@tymo/shared/payments";
import { useStaff } from "./StaffProvider";

export type FinanceFormAction = (prev: FinanceActionResult | null, form: FormData) => Promise<FinanceActionResult>;

/**
 * useActionState for engine actions that answer with FinanceActionResult:
 * success toasts the engine's message (unless `quiet`, for forms that show
 * it inline) and runs `onOk`; failures stay in state for the form to show
 * inline; a dropped connection becomes a readable failure, not an exception.
 */
export function useFinanceForm(
  action: FinanceFormAction,
  onOk?: (result: FinanceActionResult) => void,
  { quiet = false }: { quiet?: boolean } = {},
) {
  const { toast } = useStaff();
  return useActionState<FinanceActionResult | null, FormData>(async (prev, form) => {
    try {
      const result = await action(prev, form);
      if (result.ok) {
        if (!quiet) toast(result.message || "Done.", "ok");
        onOk?.(result);
      }
      return result;
    } catch {
      return { ok: false, error: "unavailable", message: "No connection. Nothing changed. Try again." };
    }
  }, null);
}
