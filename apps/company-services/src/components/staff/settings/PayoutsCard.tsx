import type { ConnectStatusView } from "@tymo/shared/payments";
import { StatusTag, buttonClass } from "@tymo/ui";
import { Card, DetailRow, SectionTitle } from "../Page";
import { AlertIcon } from "../icons";
import { DemoBadge, ExternalLink } from "../payments/parts";
import { currencyCode, statusTagTone } from "../payments/model";

/** "US" -> "United States"; falls back to the code. */
function countryName(code: string): string {
  if (!code) return "Not set";
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code.toUpperCase()) ?? code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}

const START = "/api/stripe/connect/start";
const REFRESH = "/api/stripe/connect/return";

/**
 * Payouts on Settings: Stripe Connect status in words, what Stripe still
 * needs, fees and wallets. Owners get the setup, refresh and Dashboard
 * buttons; staff read it. If the live status can't load, the basic flags
 * from the facility record still show.
 */
export function PayoutsCard({
  connect,
  basic,
  canEdit,
  ownerName,
  lastCheckedLabel,
}: {
  connect: ConnectStatusView | null;
  basic: { connected: boolean; chargesEnabled: boolean; detailsSubmitted: boolean };
  canEdit: boolean;
  ownerName: string;
  /** connect.lastSyncedAt in the facility zone. */
  lastCheckedLabel: string | null;
}) {
  const connected = connect ? connect.connected : basic.connected;
  const ready = connect
    ? connect.connected && connect.chargesEnabled && connect.payoutsEnabled && connect.requirementsDue.length === 0
    : basic.connected && basic.chargesEnabled && basic.detailsSubmitted;
  const label = connect ? connect.statusLabel : ready ? "Connected" : basic.connected ? "Needs details" : "Not connected";
  const tone = connect ? statusTagTone(connect.statusTone) : ready ? "ok" : basic.connected ? "warn" : "neutral";

  const summary = ready
    ? "Stripe pays approved bookings and memberships to your bank."
    : connected
      ? "Stripe needs a few more details before it can pay you."
      : "Connect a bank account through Stripe so approved bookings and memberships pay out to you.";

  return (
    <Card className="p-4 sm:p-5">
      <SectionTitle aside={<StatusTag tone={tone}>{label}</StatusTag>}>Payouts</SectionTitle>
      {connect?.mode === "fake" ? <DemoBadge className="mb-3" /> : null}
      <p className="text-[14.5px] leading-snug text-muted">{summary}</p>

      {connect?.disabledReason ? (
        <div role="note" className="mt-4 flex gap-2.5 rounded-xl border border-[#f0d19b] bg-warn-soft px-4 py-3 text-[14.5px] leading-snug text-[#6b4108]">
          <AlertIcon className="mt-0.5 h-5 w-5 text-warn" />
          <p>{connect.disabledReason}</p>
        </div>
      ) : null}

      {connect && connect.requirementsDue.length > 0 ? (
        <div className="mt-4 rounded-xl bg-paper px-4 py-3">
          <p className="text-[13px] font-semibold text-text">Stripe still needs</p>
          <ul className="mt-1 list-disc pl-5 text-[14.5px] leading-snug text-text marker:text-muted">
            {connect.requirementsDue.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {connect ? (
        <dl className="mt-3 divide-y divide-line">
          <DetailRow label="Card payments">{connect.chargesEnabled ? "Accepting cards" : "Not accepting cards yet"}</DetailRow>
          <DetailRow label="Payouts">{connect.payoutsEnabled ? "On" : connect.connected ? "Paused" : "Not set up"}</DetailRow>
          <DetailRow label="Tymo fee">{connect.feeLabel}</DetailRow>
          <DetailRow label="Country">
            {countryName(connect.country)} <span className="text-muted">· {currencyCode(connect.currency)}</span>
          </DetailRow>
          <DetailRow label="Apple Pay, Google Pay">{connect.walletsReady ? "Ready" : "Not set up yet"}</DetailRow>
          <DetailRow label="Last checked">{lastCheckedLabel ?? "Not checked yet"}</DetailRow>
        </dl>
      ) : (
        <p className="mt-3 text-[13.5px] text-muted">Couldn&apos;t load the latest details from Stripe. Refresh the page to try again.</p>
      )}

      {canEdit ? (
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {!connected ? (
            <a href={START} className={buttonClass({ variant: "ink", size: "sm" }, "min-h-11 px-5")}>
              Connect payouts
            </a>
          ) : !ready ? (
            <a href={START} className={buttonClass({ variant: "ink", size: "sm" }, "min-h-11 px-5")}>
              Finish payout setup
            </a>
          ) : null}
          {connected ? (
            <a href={REFRESH} className={buttonClass({ variant: "ghost", size: "sm" }, "min-h-11 px-5")}>
              Refresh status
            </a>
          ) : null}
          {connect?.dashboardUrl ? (
            <ExternalLink href={connect.dashboardUrl} className="px-5">
              Open Stripe Dashboard
            </ExternalLink>
          ) : null}
        </div>
      ) : !ready ? (
        <p className="mt-3 text-[14px] font-medium text-text">Ask {ownerName} to finish payout setup.</p>
      ) : null}
    </Card>
  );
}
