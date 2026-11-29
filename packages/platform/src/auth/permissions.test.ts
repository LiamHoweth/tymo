import { describe, expect, it } from "vitest";
import { assertCan, can, PermissionError, permissionsFor } from "./permissions";

describe("financial permissions", () => {
  it("gives owners every financial permission", () => {
    for (const p of [
      "finance.view",
      "finance.export",
      "finance.refund_full",
      "finance.refund_partial",
      "finance.reconcile",
      "payouts.manage",
      "memberships.view",
      "memberships.manage",
      "plans.manage",
    ] as const) {
      expect(can("owner", p)).toBe(true);
    }
  });

  it("limits staff to full booking refunds and the member list", () => {
    expect(permissionsFor("staff").sort()).toEqual(["finance.refund_full", "memberships.view"]);
    expect(can("staff", "finance.view")).toBe(false);
    expect(can("staff", "finance.export")).toBe(false);
    expect(can("staff", "finance.refund_partial")).toBe(false);
    expect(can("staff", "plans.manage")).toBe(false);
  });

  it("denies unknown or missing roles", () => {
    expect(can(null, "memberships.view")).toBe(false);
    expect(can(undefined, "finance.view")).toBe(false);
    expect(can("admin" as never, "finance.view")).toBe(false);
  });

  it("throws a typed error", () => {
    expect(() => assertCan("staff", "finance.export")).toThrow(PermissionError);
    expect(() => assertCan("owner", "finance.export")).not.toThrow();
  });
});
