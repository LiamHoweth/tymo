"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, Notice } from "@tymo/ui";

const EVERY_MS = 2000;
const MAX_CHECKS = 30; // about a minute

/**
 * Shown while the server hasn't confirmed the payment yet. Re-reads the
 * page (server view) every 2 seconds for about a minute; the page swaps
 * this out the moment the server says the payment is confirmed or failed.
 * It never decides success on its own.
 */
export function ConfirmingStatus({ helpLine }: { helpLine: string }) {
  const router = useRouter();
  const [checks, setChecks] = useState(0);
  const waitingTooLong = checks >= MAX_CHECKS;

  useEffect(() => {
    if (waitingTooLong) return;
    const id = window.setTimeout(() => {
      router.refresh();
      setChecks((n) => n + 1);
    }, EVERY_MS);
    return () => window.clearTimeout(id);
  }, [checks, waitingTooLong, router]);

  if (waitingTooLong) {
    return (
      <Notice
        tone="warn"
        live="polite"
        title="Still confirming your payment"
        actions={
          <Button
            variant="ghost"
            className="min-h-11"
            onClick={() => {
              setChecks(0);
              router.refresh();
            }}
          >
            Check again
          </Button>
        }
      >
        This can take a minute. Refresh this page in a moment, or {helpLine}. Don&apos;t pay again: if the payment went
        through, it shows here.
      </Notice>
    );
  }

  return (
    <Notice live="polite" title="Confirming your payment...">
      <span className="flex items-start gap-3">
        <span aria-hidden className="mt-2 h-2 w-2 shrink-0 rounded-full bg-brand motion-safe:animate-pulse" />
        <span>This usually takes a few seconds. Keep this page open; it updates on its own.</span>
      </span>
    </Notice>
  );
}
