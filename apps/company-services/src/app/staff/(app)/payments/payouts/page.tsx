import { unstable_rethrow } from "next/navigation";
import type { Metadata } from "next";
import type { ConnectStatusView } from "@tymo/shared/payments";
import { requireStaff } from "@tymo/platform/auth/remote";
import { can } from "@tymo/platform/auth/permissions";
import { getConnectStatus, listPayouts } from "@tymo/company/remote/finance";
import { ButtonLink } from "@tymo/ui";
import { Card, EmptyState, PageHeader } from "@/components/staff/Page";
import { DemoBadge, ExternalLink, OwnerOnlyState, PayoutRow } from "@/components/staff/payments/parts";

export const metadata: Metadata = { title: "Payouts" };

async function connectStatusOrNull(session: Awaited<ReturnType<typeof requireStaff>>): Promise<ConnectStatusView | null> {
  try {
    return await getConnectStatus(session);
  } catch (err) {
    unstable_rethrow(err);
    console.error("[payments] connect status unavailable", err);
    return null;
  }
}

/** Money Stripe sent from the facility's balance to its bank, newest first. */
export default async function PayoutsPage() {
  const session = await requireStaff();
  if (!can(session.role, "finance.view")) return <OwnerOnlyState title="Payouts" />;

  const [payouts, connect] = await Promise.all([listPayouts(session, { limit: 100 }), connectStatusOrNull(session)]);
  const ready = connect ? connect.payoutsEnabled : true;

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        back={{ href: "/staff/payments", label: "Payments" }}
        title={[{ text: "Payouts" }]}
        sub="Money Stripe sends from your balance to your bank."
      />

      {connect?.mode === "fake" ? <DemoBadge className="mb-4" /> : null}

      <Card className="p-4 sm:p-5">
        {payouts.length === 0 ? (
          <EmptyState
            compact
            title="No payouts yet."
            action={
              ready ? undefined : (
                <ButtonLink href="/staff/settings" variant="ink" size="sm" className="min-h-11 px-4">
                  Finish payout setup
                </ButtonLink>
              )
            }
          >
            {ready
              ? "Stripe sends your balance to your bank on a regular schedule. Each payout shows here."
              : "Payouts start once payout setup is finished in Settings."}
          </EmptyState>
        ) : (
          <ul className="divide-y divide-line">
            {payouts.map((p) => (
              <PayoutRow key={p.id} payout={p} />
            ))}
          </ul>
        )}
      </Card>

      {connect?.dashboardUrl ? (
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[13.5px] text-muted">Bank details and older payouts are in your Stripe Dashboard.</p>
          <ExternalLink href={connect.dashboardUrl}>Open Stripe Dashboard</ExternalLink>
        </div>
      ) : null}
    </div>
  );
}
