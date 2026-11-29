import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { fakePaymentsBlockedReason, stripeKeyMode } = await import("./env");

describe("fake payments guard", () => {
  it("allows fake payments outside production", () => {
    expect(fakePaymentsBlockedReason({ NODE_ENV: "development" })).toBeNull();
    expect(fakePaymentsBlockedReason({ NODE_ENV: "test" })).toBeNull();
  });

  it("fails closed in production when payments are simply missing", () => {
    expect(fakePaymentsBlockedReason({ NODE_ENV: "production" })).toMatch(/not configured/);
  });

  it("allows production fake payments only on purpose", () => {
    expect(fakePaymentsBlockedReason({ NODE_ENV: "production", PAYMENTS_MODE: "fake" })).toBeNull();
    expect(fakePaymentsBlockedReason({ NODE_ENV: "production", TYMO_DEMO: "1" })).toBeNull();
    expect(fakePaymentsBlockedReason({ NODE_ENV: "production", TYMO_SEED_DEMO: "1" })).toBeNull();
    expect(fakePaymentsBlockedReason({ NODE_ENV: "production", TYMO_PUBLIC_PREVIEW: "1" })).toBeNull();
  });

  it("does not block a Stripe-configured production service", () => {
    expect(fakePaymentsBlockedReason({ NODE_ENV: "production", STRIPE_SECRET_KEY: "sk_test_x" })).toBeNull();
    expect(fakePaymentsBlockedReason({ NODE_ENV: "production", PAYMENTS_MODE: "stripe" })).toBeNull();
  });
});

describe("session secret", () => {
  it("is required in production so checkout cookies can't use the public fallback", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SESSION_SECRET", "");
    try {
      const prod = await import("./env");
      expect(() => prod.requireSessionSecret()).toThrow(/SESSION_SECRET is not set/);
      vi.stubEnv("SESSION_SECRET", "a-private-random-value");
      vi.resetModules();
      const configured = await import("./env");
      expect(configured.requireSessionSecret()).toBe("a-private-random-value");
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("falls back in development", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SESSION_SECRET", "");
    try {
      const dev = await import("./env");
      expect(dev.requireSessionSecret()).toBeTruthy();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("stripe key mode", () => {
  it("recognizes test and live keys", () => {
    expect(stripeKeyMode("sk_test_abc")).toBe("test");
    expect(stripeKeyMode("rk_live_abc")).toBe("live");
    expect(stripeKeyMode("pk_test_abc")).toBeNull();
    expect(stripeKeyMode("")).toBeNull();
  });
});
