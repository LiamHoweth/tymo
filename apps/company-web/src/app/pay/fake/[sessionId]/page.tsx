import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getFakeCheckout } from "@/app/_lib/memberships";
import { requireBookingAccess } from "@/app/_lib/public-preview";
import { ChevronLeft } from "@/components/booking/icons";
import { isSafeRedirect } from "@/components/memberships/copy";
import { FakeCheckoutForm } from "@/components/pay/FakeCheckoutForm";
import { payFakeCheckout } from "../actions";

export const metadata: Metadata = { title: "Demo checkout" };

/**
 * Stand-in for the provider's hosted checkout when payments are fake
 * (demo and local). getFakeCheckout returns null in Stripe mode, so this
 * page doesn't exist there.
 */
export default async function FakeCheckoutPage(props: PageProps<"/pay/fake/[sessionId]">) {
  requireBookingAccess();
  const { sessionId } = await props.params;
  if (!/^[A-Za-z0-9_-]{1,255}$/.test(sessionId)) notFound();
  const checkout = await getFakeCheckout(sessionId);
  if (!checkout) notFound();

  const cancelHref = isSafeRedirect(checkout.cancelUrl) ? checkout.cancelUrl : "/";

  return (
    <>
      <p className="bg-warn-soft px-4 py-2.5 text-center text-[13px] font-bold uppercase tracking-[0.06em] text-warn">
        Demo checkout · no real money moves
      </p>
      <main className="mx-auto grid w-full max-w-5xl flex-1 gap-8 px-4 pb-16 pt-4 sm:px-6 lg:grid-cols-2 lg:gap-16 lg:pt-12">
        <section aria-labelledby="order-title" className="min-w-0">
          {/* A plain <a>: the cancel URL may be on the facility's site, outside this app's routes. */}
          <a
            href={cancelHref}
            className="-ml-1 inline-flex min-h-11 items-center gap-1 rounded-full pr-2 text-[14px] font-medium text-muted hover:text-text"
          >
            <ChevronLeft className="h-[18px] w-[18px]" />
            Cancel and go back
          </a>
          <p className="mt-4 text-[15px] font-semibold text-muted lg:mt-8">{checkout.facilityName}</p>
          <h1 id="order-title" className="mt-1 text-[17px] font-semibold text-text [overflow-wrap:anywhere]">
            {checkout.planName}
          </h1>
          <p className="mt-2 text-[34px] font-bold leading-tight tabular-nums text-text">{checkout.priceLabel}</p>
          <p className="mt-4 max-w-sm border-t border-line pt-4 text-[15px] leading-relaxed text-muted">
            Charged today, then renews automatically until you cancel. You can cancel anytime from your member page.
          </p>
        </section>

        <section aria-label="Payment" className="min-w-0 rounded-[22px] border border-line bg-white p-4 shadow-[0_18px_50px_-30px_rgb(0_9_36/0.35)] sm:p-6">
          <FakeCheckoutForm
            action={payFakeCheckout.bind(null, sessionId)}
            email={checkout.email}
            payLabel={checkout.priceLabel}
          />
        </section>
      </main>
    </>
  );
}
