import Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { assertUsableStripeKey, createStripeClient, redactSecrets, StripeKeyError, STRIPE_API_VERSION } = await import("./stripe-client");

// Obviously fake, deliberately short keys (secret scanners ignore them): only the prefix matters.
const TEST_KEY = "sk_test_FAKE51";
const LIVE_KEY = "sk_live_FAKE51";
const RESTRICTED_LIVE = "rk_live_FAKE51";

function refusal(run: () => unknown): Error {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(StripeKeyError);
    return err as Error;
  }
  throw new Error("expected the key to be refused");
}

describe("Stripe key guard", () => {
  it("accepts test keys and returns their mode", () => {
    expect(assertUsableStripeKey(TEST_KEY, { liveEnabled: false })).toBe("test");
    expect(assertUsableStripeKey("rk_test_51FAKE", { liveEnabled: false })).toBe("test");
  });

  it("refuses live keys unless TYMO_ALLOW_LIVE_PAYMENTS=1 opted in, without echoing the key", () => {
    for (const key of [LIVE_KEY, RESTRICTED_LIVE]) {
      const err = refusal(() => assertUsableStripeKey(key, { liveEnabled: false }));
      expect(err.message).toMatch(/TYMO_ALLOW_LIVE_PAYMENTS=1/);
      expect(err.message).not.toContain(key);
      expect(err.message).not.toContain("FAKE51");
    }
    expect(assertUsableStripeKey(LIVE_KEY, { liveEnabled: true })).toBe("live");
  });

  it("refuses unset, publishable and unrecognized keys without echoing them", () => {
    expect(refusal(() => assertUsableStripeKey("", { liveEnabled: true })).message).toMatch(/not set/);
    for (const key of ["pk_test_51FAKE", "pk_live_51FAKE", "whsec_51FAKE", "sk_51FAKE", " sk_test_51FAKE"]) {
      const err = refusal(() => assertUsableStripeKey(key, { liveEnabled: true }));
      expect(err.message).toMatch(/not a Stripe secret key/);
      expect(err.message).not.toContain("51FAKE");
    }
  });

  it("builds a client pinned to the SDK's API version only for an allowed key", () => {
    const stripe = createStripeClient(TEST_KEY, { liveEnabled: false });
    expect(stripe).toBeInstanceOf(Stripe);
    expect(STRIPE_API_VERSION).toBe(Stripe.API_VERSION);
    expect(() => createStripeClient(LIVE_KEY, { liveEnabled: false })).toThrow(StripeKeyError);
  });
});

describe("redactSecrets", () => {
  it("removes keys and webhook secrets from log text", () => {
    const text = "Invalid API Key provided: sk_test_****abcd; also sk_live_51FAKE and rk_test_x and whsec_abc123 and pk_live_9";
    const clean = redactSecrets(text);
    expect(clean).not.toMatch(/sk_test_|sk_live_|rk_test_|whsec_|pk_live_/);
    expect(clean).toContain("[redacted key]");
    expect(clean).toContain("[redacted secret]");
  });
});
