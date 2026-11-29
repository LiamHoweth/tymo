import "server-only";

const trim = (url: string) => url.replace(/\/+$/, "");
const isProduction = process.env.NODE_ENV === "production";

/** Server-side configuration. Read once; every value has a dev-safe default. */
export const env = {
  databaseUrl: process.env.DATABASE_URL || "",
  /** Company website (renter booking pages). */
  companyWebUrl: trim(process.env.COMPANY_WEB_URL || process.env.APP_URL || "http://localhost:3000"),
  /** Company services (staff app, sign-in links, Stripe Connect return). */
  companyServicesUrl: trim(process.env.COMPANY_SERVICES_URL || process.env.APP_URL || "http://localhost:3001"),
  /** Tymo services (Stripe webhooks, cron, dev outbox). */
  tymoServicesUrl: trim(process.env.TYMO_SERVICES_URL || "http://localhost:3002"),
  /** Tymo's marketing website. */
  tymoWebUrl: trim(process.env.TYMO_WEB_URL || "http://localhost:3003"),
  sessionSecret: process.env.SESSION_SECRET || "dev-only-session-secret-change-me",
  cronSecret: process.env.CRON_SECRET || "dev-cron-secret",
  paymentsMode: (process.env.PAYMENTS_MODE === "stripe" || process.env.PAYMENTS_MODE === "fake"
    ? process.env.PAYMENTS_MODE
    : process.env.STRIPE_SECRET_KEY
      ? "stripe"
      : "fake") as "stripe" | "fake",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripePublishableKey: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || "",
  /**
   * Webhook signing secret(s). Comma-separated so the Connect endpoint and an
   * optional platform endpoint (or a secret being rolled) can both verify.
   */
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  stripeWebhookSecrets: (process.env.STRIPE_WEBHOOK_SECRET || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  /**
   * Live payments need an explicit opt-in on top of a live key, so a pasted
   * sk_live_ key can never charge real cards by accident.
   */
  stripeLiveEnabled: process.env.TYMO_ALLOW_LIVE_PAYMENTS === "1",
  /**
   * Tymo's default platform fee in basis points (200 = 2%); per-facility
   * tenants.platform_fee_bps overrides it. A business decision: development
   * defaults to 200, production to 0 until TYMO_FEE_BPS is set on purpose.
   */
  tymoFeeBps: process.env.TYMO_FEE_BPS ? Number(process.env.TYMO_FEE_BPS) : isProduction ? 0 : 200,
  tymoFeeBpsSet: !!process.env.TYMO_FEE_BPS,
  resendApiKey: process.env.RESEND_API_KEY || "",
  emailFrom: process.env.EMAIL_FROM || "bookings@booktymo.com",
  isProd: process.env.NODE_ENV === "production",
  /** Public demo deployment: shows one-tap sign-in for the seeded demo staff. Never set for a real facility. */
  demoMode: process.env.TYMO_DEMO === "1",
  /**
   * Tymo admin console (tymo services /admin) username. The admin1 default
   * is for development only (this repo is public); production needs
   * TYMO_ADMIN_USER or admin sign-in stays off.
   */
  adminUser: process.env.TYMO_ADMIN_USER || (isProduction ? "" : "admin1"),
  /** Admin console password; development default admin1, production needs TYMO_ADMIN_PASSWORD. */
  adminPassword: process.env.TYMO_ADMIN_PASSWORD || (isProduction ? "" : "admin1"),
  /** True when SESSION_SECRET is set (the fallback above is public, so production admin sign-in requires it). */
  sessionSecretSet: !!process.env.SESSION_SECRET,
  /**
   * Inboxes that get a copy of every new booking request (TYMO_REQUEST_COPY_TO,
   * comma-separated). Set per deploy; never put real addresses in this public repo.
   */
  requestCopyTo: (process.env.TYMO_REQUEST_COPY_TO || "")
    .split(",")
    .map((addr) => addr.trim().toLowerCase())
    .filter((addr) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)),
} as const;

/**
 * SESSION_SECRET for signing or encrypting anything security-relevant. In
 * production a missing secret is an error (the fallback is published in
 * this public repo); in development the fallback keeps things working.
 */
export function requireSessionSecret(): string {
  if (isProduction && !process.env.SESSION_SECRET) {
    throw new Error("SESSION_SECRET is not set. Set a private random value on this service.");
  }
  return env.sessionSecret;
}

/**
 * Why fake payments must not run here, or null when they may. Fake payments
 * treat unknown payment ids as authorized holds, so in production they are
 * allowed only on purpose: PAYMENTS_MODE=fake, or a demo/preview deployment
 * (TYMO_DEMO, TYMO_SEED_DEMO, TYMO_PUBLIC_PREVIEW). A production service that
 * merely lost its STRIPE_SECRET_KEY fails closed instead of confirming
 * bookings with no charge.
 */
export function fakePaymentsBlockedReason(e: NodeJS.ProcessEnv = process.env): string | null {
  if (e.NODE_ENV !== "production") return null;
  if (e.PAYMENTS_MODE === "stripe" || (!e.PAYMENTS_MODE && e.STRIPE_SECRET_KEY)) return null;
  if (e.PAYMENTS_MODE === "fake") return null;
  if (e.TYMO_DEMO === "1" || e.TYMO_SEED_DEMO === "1" || e.TYMO_PUBLIC_PREVIEW === "1") return null;
  return "Payments are not configured: set STRIPE_SECRET_KEY (with PAYMENTS_MODE=stripe), or PAYMENTS_MODE=fake for a demo.";
}

/** "test" for sk_test_/rk_test_ keys, "live" for live keys, null when unset or unrecognized. */
export function stripeKeyMode(key: string = env.stripeSecretKey): "test" | "live" | null {
  if (/^(sk|rk)_test_/.test(key)) return "test";
  if (/^(sk|rk)_live_/.test(key)) return "live";
  return null;
}
