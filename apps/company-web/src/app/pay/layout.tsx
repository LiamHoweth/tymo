import type { Metadata } from "next";

// Payment pages carry a session id in the URL: keep them out of search results and referrers.
export const metadata: Metadata = {
  title: { absolute: "Checkout", template: "%s" },
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/**
 * Hosted payment pages (demo checkout). They sit outside /book/[slug], so
 * they carry no facility branding: a plain, neutral page like a payment
 * provider's own checkout.
 */
export default function PayLayout({ children }: LayoutProps<"/pay">) {
  return <div className="flex min-h-dvh flex-col bg-paper">{children}</div>;
}
