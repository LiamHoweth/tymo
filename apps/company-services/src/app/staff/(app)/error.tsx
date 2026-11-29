"use client";

import { ErrorState } from "@/components/staff/ErrorState";

/** Error boundary for every staff page; the shell and tab bar stay usable. */
export default function StaffError({ error, retry }: { error: unknown; retry: () => void }) {
  return <ErrorState error={error} retry={retry} />;
}
