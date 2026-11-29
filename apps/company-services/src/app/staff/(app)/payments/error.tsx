"use client";

import { ErrorState } from "@/components/staff/ErrorState";

/** Payments pages that fail to load: nothing about money changed. */
export default function PaymentsError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <ErrorState
      error={error}
      retry={retry}
      title="Payments didn't load."
      body="Something went wrong on our side. No payments or refunds changed. Try again in a moment."
      offlineBody="Check your signal and try again. Payments need a connection."
    />
  );
}
