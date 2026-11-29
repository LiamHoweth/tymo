import { describe, expect, it } from "vitest";
import {
  currencyExponent,
  formatMoney,
  intervalLabel,
  minimumChargeMinor,
  minorToDecimalString,
  monthlyEquivalentMinor,
  roundToChargeable,
  toMinorUnits,
} from "./money";

describe("currency minor units", () => {
  it("knows two-, zero- and three-decimal currencies", () => {
    expect(currencyExponent("usd")).toBe(2);
    expect(currencyExponent("EUR")).toBe(2);
    expect(currencyExponent("jpy")).toBe(0);
    expect(currencyExponent("krw")).toBe(0);
    expect(currencyExponent("kwd")).toBe(3);
  });

  it("parses typed amounts without floating point", () => {
    expect(toMinorUnits("12", "usd")).toBe(1200);
    expect(toMinorUnits("12.5", "usd")).toBe(1250);
    expect(toMinorUnits("$1,250.05", "usd")).toBe(125005);
    expect(toMinorUnits("0.1", "usd")).toBe(10);
    // 0.1 + 0.2 style float traps never happen: 19.99 stays exact.
    expect(toMinorUnits("19.99", "usd")).toBe(1999);
    expect(toMinorUnits("1200", "jpy")).toBe(1200);
    expect(toMinorUnits("1.234", "kwd")).toBe(1234);
  });

  it("rejects malformed or over-precise input", () => {
    expect(toMinorUnits("", "usd")).toBeNull();
    expect(toMinorUnits("abc", "usd")).toBeNull();
    expect(toMinorUnits("1.234", "usd")).toBeNull();
    expect(toMinorUnits("12.5", "jpy")).toBeNull();
    expect(toMinorUnits("-5", "usd")).toBeNull();
    expect(toMinorUnits("1e3", "usd")).toBeNull();
  });

  it("formats per currency", () => {
    expect(formatMoney(1250, "usd")).toBe("$12.50");
    expect(formatMoney(1200, "jpy")).toBe("¥1,200");
    expect(formatMoney(1234, "kwd")).toContain("1.234");
  });

  it("writes plain decimals for CSV", () => {
    expect(minorToDecimalString(1250, "usd")).toBe("12.50");
    expect(minorToDecimalString(5, "usd")).toBe("0.05");
    expect(minorToDecimalString(-1250, "usd")).toBe("-12.50");
    expect(minorToDecimalString(1200, "jpy")).toBe("1200");
    expect(minorToDecimalString(1234, "kwd")).toBe("1.234");
  });

  it("rounds three-decimal amounts to chargeable multiples of 10", () => {
    expect(roundToChargeable(1234, "kwd")).toBe(1230);
    expect(roundToChargeable(1235, "kwd")).toBe(1240);
    expect(roundToChargeable(1235, "usd")).toBe(1235);
  });

  it("has Stripe minimums with a safe default", () => {
    expect(minimumChargeMinor("usd")).toBe(50);
    expect(minimumChargeMinor("gbp")).toBe(30);
    expect(minimumChargeMinor("mxn")).toBe(1000);
    expect(minimumChargeMinor("xyz")).toBe(50);
  });
});

describe("monthly recurring revenue", () => {
  it("normalizes intervals to a month, rounding half up", () => {
    expect(monthlyEquivalentMinor(4900, "month")).toBe(4900);
    expect(monthlyEquivalentMinor(12000, "year")).toBe(1000);
    expect(monthlyEquivalentMinor(39900, "year")).toBe(3325);
    expect(monthlyEquivalentMinor(1000, "week")).toBe(4333);
    expect(monthlyEquivalentMinor(9000, "month", 3)).toBe(3000);
  });

  it("labels intervals", () => {
    expect(intervalLabel("month")).toBe("/month");
    expect(intervalLabel("month", 3)).toBe("every 3 months");
  });
});
