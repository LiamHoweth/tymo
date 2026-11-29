import { describe, expect, it } from "vitest";
import { isCancellable, membershipQuery, parseMembershipFilters, parsePlanForm, planPricePreview } from "./model";

describe("parseMembershipFilters", () => {
  it("reads the tab, search and page", () => {
    expect(parseMembershipFilters({ status: "past_due", q: "  sam  lee ", page: "2" })).toEqual({ q: "sam lee", status: "past_due", page: 2 });
  });
  it("falls back to all members on page 1", () => {
    expect(parseMembershipFilters({ status: "vip", page: "0" })).toEqual({ status: "all", page: 1 });
    expect(parseMembershipFilters(new URLSearchParams("page=abc"))).toEqual({ status: "all", page: 1 });
  });
  it("builds links that keep the view", () => {
    expect(membershipQuery({ status: "all" })).toBe("");
    expect(membershipQuery({ status: "canceled", q: "sam" }, 3)).toBe("?status=canceled&q=sam&page=3");
  });
});

describe("isCancellable", () => {
  it("allows live memberships only", () => {
    expect(isCancellable("active")).toBe(true);
    expect(isCancellable("past_due")).toBe(true);
    expect(isCancellable("canceled")).toBe(false);
    expect(isCancellable("pending")).toBe(false);
  });
});

describe("parsePlanForm", () => {
  it("accepts a valid plan", () => {
    expect(
      parsePlanForm({ name: "  Adult   monthly ", description: "", price: "49", interval: "month", intervalCount: "1" }, "usd"),
    ).toEqual({ ok: true, input: { name: "Adult monthly", description: null, priceCents: 4900, interval: "month", intervalCount: 1 } });
  });

  it("parses prices in minor units for other currencies", () => {
    const jpy = parsePlanForm({ name: "Juniors", price: "5000", interval: "year", intervalCount: "1" }, "jpy");
    expect(jpy).toMatchObject({ ok: true, input: { priceCents: 5000 } });
  });

  it("returns a message per field", () => {
    const r = parsePlanForm({ name: "", price: "49.999", interval: "fortnight", intervalCount: "1" }, "usd");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.fieldErrors.name).toBeTruthy();
    expect(r.fieldErrors.price).toBeTruthy();
    expect(r.fieldErrors.interval).toBeTruthy();
    expect(r.message).toBe("Check the highlighted fields.");
  });

  it("enforces Stripe's minimum and interval limits", () => {
    const low = parsePlanForm({ name: "Drop-in", price: "0.25", interval: "week", intervalCount: "1" }, "usd");
    expect(low).toMatchObject({ ok: false, fieldErrors: { price: "The lowest price Stripe can charge is $0.50." } });
    const long = parsePlanForm({ name: "Season", price: "100", interval: "month", intervalCount: "13" }, "usd");
    expect(long).toMatchObject({ ok: false, fieldErrors: { intervalCount: "Enter a number from 1 to 12." } });
    const yearly = parsePlanForm({ name: "Annual", price: "300", interval: "year", intervalCount: "2" }, "usd");
    expect(yearly).toMatchObject({ ok: false, fieldErrors: { intervalCount: "Yearly plans renew every year." } });
  });
});

describe("planPricePreview", () => {
  it("previews what members will pay", () => {
    expect(planPricePreview("49", "usd", "month", "1")).toBe("$49.00/month");
    expect(planPricePreview("120", "usd", "month", "3")).toBe("$120.00 every 3 months");
    expect(planPricePreview("", "usd", "month", "1")).toBeNull();
    expect(planPricePreview("12", "usd", "decade", "1")).toBeNull();
  });
});
