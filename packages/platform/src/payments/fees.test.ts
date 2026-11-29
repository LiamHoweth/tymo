import { describe, expect, it } from "vitest";
import {
  applicationFeeCents,
  applicationFeePercent,
  applicationFeeRefundCents,
  isValidFeeBps,
  MAX_FEE_BPS,
  platformFeeCents,
  resolveFeeBps,
} from "./fees";

describe("platform fee", () => {
  it("rounds half up in integer cents", () => {
    expect(applicationFeeCents(6000, 200)).toBe(120);
    expect(applicationFeeCents(1, 200)).toBe(0);
    expect(applicationFeeCents(25, 200)).toBe(1); // 0.5 rounds up
    expect(applicationFeeCents(4950, 275)).toBe(136); // 136.125
  });

  it("prefers the facility override, then the platform default", () => {
    expect(resolveFeeBps(null, 200)).toBe(200);
    expect(resolveFeeBps(undefined, 200)).toBe(200);
    expect(resolveFeeBps(150, 200)).toBe(150);
    expect(resolveFeeBps(0, 200)).toBe(0); // a negotiated 0% is honored
  });

  it("treats invalid rates as no fee instead of overcharging", () => {
    expect(resolveFeeBps(-5, 200)).toBe(0);
    expect(resolveFeeBps(MAX_FEE_BPS + 1, 200)).toBe(0);
    expect(resolveFeeBps(null, Number.NaN)).toBe(0);
    expect(resolveFeeBps(null, 2.5)).toBe(0);
    expect(isValidFeeBps(MAX_FEE_BPS)).toBe(true);
  });

  it("adds the fixed part and never exceeds the amount", () => {
    expect(platformFeeCents(6000, 200, 30)).toBe(150);
    expect(platformFeeCents(100, 200, 500)).toBe(100);
    expect(platformFeeCents(0, 200, 30)).toBe(0);
    expect(platformFeeCents(6000, 200, -30)).toBe(120);
  });

  it("converts bps to Stripe's subscription percent", () => {
    expect(applicationFeePercent(200)).toBe(2);
    expect(applicationFeePercent(275)).toBe(2.75);
    expect(applicationFeePercent(0)).toBe(0);
  });

  it("returns Tymo's fee in proportion to a refund", () => {
    expect(applicationFeeRefundCents(6000, 6000, 120)).toBe(120);
    expect(applicationFeeRefundCents(3000, 6000, 120)).toBe(60);
    expect(applicationFeeRefundCents(1000, 6000, 120)).toBe(20);
    expect(applicationFeeRefundCents(100, 0, 120)).toBe(0);
  });
});
