import { describe, expect, it } from "vitest";
import { AUTH_FAILED_COPY, CARD_DECLINED_COPY, SEND_RATE_LIMITED_COPY, cardErrorCopy } from "./copy";

describe("cardErrorCopy (Stripe.js errors in plain words)", () => {
  it("explains a failed or abandoned 3-D Secure check", () => {
    expect(cardErrorCopy({ type: "invalid_request_error", code: "payment_intent_authentication_failure" })).toBe(
      AUTH_FAILED_COPY,
    );
  });

  it("never echoes a bank's raw decline text", () => {
    expect(cardErrorCopy({ type: "card_error", code: "card_declined", message: "Do not honor (05)" })).toBe(CARD_DECLINED_COPY);
    expect(cardErrorCopy({ type: "card_error", message: "Something odd" })).toBe(CARD_DECLINED_COPY);
  });

  it("names fixable card problems", () => {
    expect(cardErrorCopy({ type: "card_error", code: "expired_card" })).toMatch(/expired/);
    expect(cardErrorCopy({ type: "card_error", code: "incorrect_cvc" })).toMatch(/security code/);
    expect(cardErrorCopy({ type: "card_error", code: "card_declined", decline_code: "insufficient_funds" })).toMatch(
      /insufficient funds/,
    );
  });

  it("always says no money moved", () => {
    for (const error of [
      { type: "card_error", code: "expired_card" },
      { type: "card_error", code: "processing_error" },
      { type: "validation_error", message: "Your card number is incomplete" },
      { type: "api_connection_error" },
    ]) {
      expect(cardErrorCopy(error)).toMatch(/haven't been charged/);
    }
    expect(SEND_RATE_LIMITED_COPY).toMatch(/haven't been charged/);
  });
});
