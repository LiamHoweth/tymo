"use client";

import { ErrorState } from "@/components/staff/ErrorState";

/** Members pages that fail to load: memberships keep renewing either way. */
export default function MembershipsError({ error, retry }: { error: unknown; retry: () => void }) {
  return (
    <ErrorState
      error={error}
      retry={retry}
      title="Members didn't load."
      body="Something went wrong on our side. Memberships keep renewing as usual. Try again in a moment."
      offlineBody="Check your signal and try again. Members need a connection."
    />
  );
}
