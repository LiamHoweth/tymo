"use client";

import { Button, Notice } from "@tymo/ui";
import { LOAD_FAILED_COPY } from "@/components/booking/copy";

/** The checkout page failed to load. */
export default function CheckoutError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-4 py-16">
      <h1 className="text-[22px] font-bold text-text">Checkout didn&apos;t load</h1>
      <Notice
        tone="danger"
        live="assertive"
        className="mt-4"
        actions={
          <Button variant="ghost" className="min-h-11" onClick={() => retry()}>
            Try again
          </Button>
        }
      >
        {LOAD_FAILED_COPY} You haven&apos;t been charged.
      </Notice>
    </main>
  );
}
