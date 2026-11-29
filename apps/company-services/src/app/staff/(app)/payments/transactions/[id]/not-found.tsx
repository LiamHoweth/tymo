import { ButtonLink } from "@tymo/ui";
import { Card } from "@/components/staff/Page";

export default function TransactionNotFound() {
  return (
    <div className="mx-auto max-w-xl">
      <Card className="px-5 py-10 text-center sm:px-8">
        <h1 className="text-[20px] font-bold tracking-[-0.01em] text-ink">Payment not found.</h1>
        <p className="mx-auto mt-2 max-w-sm text-[15px] leading-snug text-muted">
          The link may be wrong, or the payment belongs to another facility.
        </p>
        <div className="mt-6 flex flex-col justify-center gap-2 sm:flex-row">
          <ButtonLink href="/staff/payments/transactions" variant="ink">
            Go to Transactions
          </ButtonLink>
          <ButtonLink href="/staff/payments" variant="ghost">
            Go to Payments
          </ButtonLink>
        </div>
      </Card>
    </div>
  );
}
