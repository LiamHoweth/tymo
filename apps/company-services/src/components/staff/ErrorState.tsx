"use client";

import { useEffect, useSyncExternalStore } from "react";
import { Button, ButtonLink } from "@tymo/ui";
import { Card } from "./Page";
import { AlertIcon, OfflineIcon } from "./icons";

function subscribe(cb: () => void) {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  return () => {
    window.removeEventListener("online", cb);
    window.removeEventListener("offline", cb);
  };
}

/**
 * Body of every staff error boundary: what happened, a retry, and a way
 * out. Offline gets its own words because the fix is different.
 */
export function ErrorState({
  error,
  retry,
  title = "This page didn't load.",
  body = "Something went wrong on our side. Try again in a moment. New requests still reach your email.",
  offlineBody = "Check your signal and try again. Approve and decline need a connection.",
  back = { href: "/staff", label: "Go to Approvals" },
}: {
  error: unknown;
  retry: () => void;
  title?: string;
  body?: string;
  offlineBody?: string;
  back?: { href: string; label: string };
}) {
  const online = useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    () => true,
  );

  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error && "digest" in error ? String((error as { digest?: string }).digest ?? "") : "";

  return (
    <div className="mx-auto max-w-xl">
      <Card className="px-5 py-8 text-center sm:px-8">
        <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-full bg-paper text-ink">
          {online ? <AlertIcon className="h-6 w-6" /> : <OfflineIcon className="h-6 w-6" />}
        </div>
        <h1 className="text-[20px] font-bold tracking-[-0.01em] text-ink">{online ? title : "No connection."}</h1>
        <p className="mx-auto mt-2 max-w-sm text-[15px] leading-snug text-muted">{online ? body : offlineBody}</p>
        <div className="mt-6 flex flex-col justify-center gap-2 sm:flex-row">
          <Button onClick={() => retry()} variant="ink">
            Try again
          </Button>
          <ButtonLink href={back.href} variant="ghost">
            {back.label}
          </ButtonLink>
        </div>
        {digest ? <p className="mt-5 text-[12px] text-muted/80">Error code {digest}</p> : null}
      </Card>
    </div>
  );
}
