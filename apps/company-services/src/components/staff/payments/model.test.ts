import { describe, expect, it } from "vitest";
import {
  activeFilterCount,
  contentDisposition,
  formatInstant,
  minusMoney,
  pageSummary,
  parsePeriod,
  parseRefundAmount,
  parseTransactionFilters,
  periodHref,
  periodRange,
  readParam,
  statusTagTone,
  transactionQuery,
} from "./model";

describe("readParam", () => {
  it("reads the first value from a record or URLSearchParams, trimmed", () => {
    expect(readParam({ q: ["  jordan ", "x"] }, "q")).toBe("jordan");
    expect(readParam(new URLSearchParams("q=%20sam%20"), "q")).toBe("sam");
    expect(readParam({ q: "   " }, "q")).toBeUndefined();
    expect(readParam({}, "q")).toBeUndefined();
  });
});

describe("period", () => {
  it("defaults to this month and accepts the four presets", () => {
    expect(parsePeriod({})).toBe("this_month");
    expect(parsePeriod({ period: "last_month" })).toBe("last_month");
    expect(parsePeriod({ period: "this_year" })).toBe("this_year");
    expect(parsePeriod({ period: "custom" })).toBe("this_month");
    expect(parsePeriod({ period: "forever" })).toBe("this_month");
  });

  it("keeps this month's link clean", () => {
    expect(periodHref("this_month")).toBe("/staff/payments");
    expect(periodHref("last_30_days")).toBe("/staff/payments?period=last_30_days");
  });
});

describe("parseTransactionFilters", () => {
  it("keeps known values and drops the rest", () => {
    const f = parseTransactionFilters({
      q: "  Jordan   Reyes ",
      kind: "membership",
      status: "failed",
      from: "2026-11-01",
      to: "2026-11-30",
      page: "3",
    });
    expect(f).toEqual({ q: "Jordan Reyes", kind: "membership", status: "failed", from: "2026-11-01", to: "2026-11-30", page: 3 });

    expect(parseTransactionFilters({ kind: "gift", status: "lost", from: "2026-02-30", to: "yesterday", page: "-2" })).toEqual({ page: 1 });
  });

  it("swaps dates given backwards and caps long searches and pages", () => {
    const f = parseTransactionFilters(new URLSearchParams(`from=2026-12-31&to=2026-12-01&q=${"a".repeat(300)}&page=999999`));
    expect(f.from).toBe("2026-12-01");
    expect(f.to).toBe("2026-12-31");
    expect(f.q).toHaveLength(100);
    expect(f.page).toBe(10_000);
  });

  it("round-trips through transactionQuery", () => {
    const f = parseTransactionFilters({ q: "visa 4242", status: "refunded", page: "2" });
    expect(transactionQuery(f, f.page)).toBe("?q=visa+4242&status=refunded&page=2");
    expect(transactionQuery(f)).toBe("?q=visa+4242&status=refunded");
    expect(transactionQuery({}, 1)).toBe("");
    expect(parseTransactionFilters(new URLSearchParams(transactionQuery(f, 2).slice(1)))).toEqual(f);
  });

  it("counts the filters a person set", () => {
    expect(activeFilterCount({})).toBe(0);
    expect(activeFilterCount({ q: "x", kind: "booking", from: "2026-01-01" })).toBe(3);
  });
});

describe("pageSummary", () => {
  it("describes a middle page", () => {
    expect(pageSummary(2, 25, 132)).toEqual({ first: 26, last: 50, total: 132, pages: 6, page: 2, hasPrev: true, hasNext: true });
  });
  it("handles empty lists and pages past the end", () => {
    expect(pageSummary(1, 25, 0)).toMatchObject({ first: 0, last: 0, pages: 1, hasPrev: false, hasNext: false });
    expect(pageSummary(9, 25, 30)).toMatchObject({ page: 2, first: 26, last: 30, hasNext: false });
  });
});

describe("display", () => {
  it("maps engine tones to tag tones", () => {
    expect(statusTagTone("good")).toBe("ok");
    expect(statusTagTone("waiting")).toBe("warn");
    expect(statusTagTone("bad")).toBe("danger");
    expect(statusTagTone("neutral")).toBe("neutral");
  });

  it("formats instants in the facility zone", () => {
    const now = new Date("2026-11-28T12:00:00Z");
    expect(formatInstant("2026-11-28T22:05:00Z", "America/Chicago", now)).toBe("Nov 28, 4:05 PM");
    expect(formatInstant("2025-01-02T15:00:00Z", "America/Chicago", now)).toBe("Jan 2, 2025, 9:00 AM");
    expect(formatInstant(null, "America/Chicago", now)).toBeNull();
    expect(formatInstant("not a date", "America/Chicago", now)).toBeNull();
  });

  it("describes a period's dates", () => {
    const now = new Date("2026-11-28T12:00:00Z");
    expect(periodRange("2026-11-01", "2026-11-28", now)).toBe("Nov 1 to Nov 28");
    expect(periodRange("2025-12-01", "2025-12-31", now)).toBe("Dec 1, 2025 to Dec 31, 2025");
    expect(periodRange("2026-11-28", "2026-11-28", now)).toBe("Nov 28");
    expect(periodRange("soon", "2026-11-28", now)).toBeNull();
  });

  it("writes deductions with a minus sign", () => {
    expect(minusMoney(1250, "usd")).toBe("−$12.50");
    expect(minusMoney(-1250, "usd")).toBe("−$12.50");
    expect(minusMoney(0, "usd")).toBe("$0.00");
  });

  it("builds a safe attachment header", () => {
    expect(contentDisposition("redbud-transactions-2026-11.csv")).toBe(
      "attachment; filename=\"redbud-transactions-2026-11.csv\"; filename*=UTF-8''redbud-transactions-2026-11.csv",
    );
    const header = contentDisposition('bad"\r\nname.csv');
    expect(header).not.toMatch(/[\r\n]/);
    expect(header.startsWith('attachment; filename="bad_name.csv"')).toBe(true);
  });
});

describe("parseRefundAmount", () => {
  const base = { currency: "usd", refundableCents: 4900 };

  it("takes a full refund as is", () => {
    expect(parseRefundAmount({ ...base, mode: "full", amountText: "" })).toEqual({ ok: true, amount: "full", cents: 4900 });
  });

  it("parses a typed part refund without floats", () => {
    expect(parseRefundAmount({ ...base, mode: "partial", amountText: "$12.50" })).toEqual({ ok: true, amount: { cents: 1250 }, cents: 1250 });
    expect(parseRefundAmount({ ...base, mode: "partial", amountText: "0.10" })).toEqual({ ok: true, amount: { cents: 10 }, cents: 10 });
  });

  it("treats the whole remaining amount as a full refund", () => {
    expect(parseRefundAmount({ ...base, mode: "partial", amountText: "49" })).toEqual({ ok: true, amount: "full", cents: 4900 });
  });

  it("explains bad amounts", () => {
    expect(parseRefundAmount({ ...base, mode: "partial", amountText: "" })).toEqual({ ok: false, message: "Enter an amount up to $49.00." });
    expect(parseRefundAmount({ ...base, mode: "partial", amountText: "12.345" })).toMatchObject({ ok: false });
    expect(parseRefundAmount({ ...base, mode: "partial", amountText: "abc" })).toMatchObject({ ok: false });
    expect(parseRefundAmount({ ...base, mode: "partial", amountText: "0" })).toMatchObject({ ok: false });
    expect(parseRefundAmount({ ...base, mode: "partial", amountText: "50" })).toEqual({
      ok: false,
      message: "That's more than the $49.00 left to refund.",
    });
    expect(parseRefundAmount({ ...base, mode: "other", amountText: "" })).toMatchObject({ ok: false });
    expect(parseRefundAmount({ ...base, refundableCents: 0, mode: "full", amountText: "" })).toMatchObject({ ok: false });
  });

  it("respects zero-decimal currencies", () => {
    expect(parseRefundAmount({ currency: "jpy", refundableCents: 5000, mode: "partial", amountText: "1200" })).toEqual({
      ok: true,
      amount: { cents: 1200 },
      cents: 1200,
    });
    expect(parseRefundAmount({ currency: "jpy", refundableCents: 5000, mode: "partial", amountText: "12.5" })).toMatchObject({ ok: false });
  });
});
