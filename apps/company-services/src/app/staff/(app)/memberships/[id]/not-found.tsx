import { ButtonLink } from "@tymo/ui";
import { Card } from "@/components/staff/Page";

export default function MembershipNotFound() {
  return (
    <div className="mx-auto max-w-xl">
      <Card className="px-5 py-10 text-center sm:px-8">
        <h1 className="text-[20px] font-bold tracking-[-0.01em] text-ink">Member not found.</h1>
        <p className="mx-auto mt-2 max-w-sm text-[15px] leading-snug text-muted">
          The link may be wrong, or the membership belongs to another facility.
        </p>
        <div className="mt-6 flex justify-center">
          <ButtonLink href="/staff/memberships" variant="ink">
            Go to Members
          </ButtonLink>
        </div>
      </Card>
    </div>
  );
}
