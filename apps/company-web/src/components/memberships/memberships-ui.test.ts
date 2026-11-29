import { describe, expect, it } from "vitest";
import {
  CONSENT_REQUIRED_COPY,
  cleanSessionId,
  consentText,
  everyWords,
  headlineLines,
  isSafeRedirect,
  membershipContactLine,
  planPriceLine,
  reachTheDesk,
  statusTagTone,
  validateJoin,
} from "./copy";

const monthly = { priceCents: 4900, currency: "usd", interval: "month" as const, intervalCount: 1 };

describe("plan prices", () => {
  it("writes the amount with the interval", () => {
    expect(planPriceLine(monthly)).toBe("$49.00/month");
    expect(planPriceLine({ ...monthly, priceCents: 12000, intervalCount: 3 })).toBe("$120.00 every 3 months");
    expect(planPriceLine({ priceCents: 5000, currency: "jpy", interval: "week", intervalCount: 1 })).toBe("¥5,000/week");
  });

  it("words the renewal cadence", () => {
    expect(everyWords("month")).toBe("every month");
    expect(everyWords("year", 1)).toBe("every year");
    expect(everyWords("week", 2)).toBe("every 2 weeks");
  });
});

describe("recurring-charge consent", () => {
  it("states the amount, the interval, automatic renewal and how to cancel", () => {
    const text = consentText(monthly);
    expect(text).toBe(
      "I agree to be charged $49.00 today and every month after that until I cancel. " +
        "My membership renews automatically. I can cancel anytime from my member page.",
    );
  });

  it("handles multi-period plans", () => {
    expect(consentText({ ...monthly, priceCents: 9900, interval: "year", intervalCount: 1 })).toContain(
      "$99.00 today and every year after that",
    );
    expect(consentText({ ...monthly, intervalCount: 3 })).toContain("every 3 months after that");
  });
});

describe("join validation", () => {
  const ok = { name: "Jamie Ortiz", email: "jamie@example.com", phone: "(580) 555-0142", acceptTerms: true };

  it("passes complete details", () => {
    expect(validateJoin(ok)).toEqual({});
    expect(validateJoin({ ...ok, phone: "+1 580 555 0142" })).toEqual({});
  });

  it("requires the consent box and says why", () => {
    expect(validateJoin({ ...ok, acceptTerms: false })).toEqual({ acceptTerms: CONSENT_REQUIRED_COPY });
  });

  it("flags each bad field in words", () => {
    const errors = validateJoin({ name: " ", email: "jamie@", phone: "555", acceptTerms: true });
    expect(errors.name).toBe("Enter your name.");
    expect(errors.email).toMatch(/^Enter an email address/);
    expect(errors.phone).toBe("Enter a 10-digit phone number.");
    expect(validateJoin({ ...ok, name: "x".repeat(121) }).name).toBe("Use 120 characters or fewer.");
  });
});

describe("member page helpers", () => {
  it("outlines the last word of the headline", () => {
    expect(headlineLines("You're a member.")).toEqual([[{ text: "You're a" }, { text: "member.", outline: true }]]);
    expect(headlineLines("Cancelled")).toEqual(["Cancelled"]);
  });

  it("maps engine tones to tags (status is always in words too)", () => {
    expect(statusTagTone("good")).toBe("ok");
    expect(statusTagTone("waiting")).toBe("warn");
    expect(statusTagTone("bad")).toBe("danger");
    expect(statusTagTone("neutral")).toBe("neutral");
  });

  it("points to the front desk by phone, then email", () => {
    expect(membershipContactLine({ contactPhone: "5805550142", contactEmail: "desk@example.com" })).toBe(
      "Questions about your membership? Call the front desk at (580) 555-0142.",
    );
    expect(reachTheDesk({ contactPhone: null, contactEmail: "desk@example.com" })).toBe("email desk@example.com");
    expect(reachTheDesk({ contactPhone: null, contactEmail: null })).toBe("ask at the front desk");
  });

  it("only passes checkout session ids that look like ids", () => {
    expect(cleanSessionId("cs_test_a1B2c3")).toBe("cs_test_a1B2c3");
    expect(cleanSessionId(["fake_123", "other"])).toBe("fake_123");
    expect(cleanSessionId("{CHECKOUT_SESSION_ID}")).toBeUndefined();
    expect(cleanSessionId("x".repeat(256))).toBeUndefined();
    expect(cleanSessionId(undefined)).toBeUndefined();
  });
});

describe("redirect safety", () => {
  it("follows http(s) URLs and same-site paths", () => {
    expect(isSafeRedirect("https://checkout.stripe.com/c/pay/cs_test_123")).toBe(true);
    expect(isSafeRedirect("http://localhost:3000/pay/fake/abc")).toBe(true);
    expect(isSafeRedirect("/book/redbud/memberships/m/tok?session_id=abc")).toBe(true);
  });

  it("refuses script, protocol-relative and credentialed URLs", () => {
    expect(isSafeRedirect("javascript:alert(1)")).toBe(false);
    expect(isSafeRedirect("data:text/html,hi")).toBe(false);
    expect(isSafeRedirect("//evil.example/path")).toBe(false);
    expect(isSafeRedirect("/\\evil.example")).toBe(false);
    expect(isSafeRedirect("https://user:pass@example.com/")).toBe(false);
    expect(isSafeRedirect("")).toBe(false);
    expect(isSafeRedirect(null)).toBe(false);
  });
});
