import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const { clientKeyFrom } = await import("./client-key");

const from = (values: Record<string, string>) => clientKeyFrom(new Headers(values));

describe("clientKeyFrom (rate-limit key from proxy headers)", () => {
  it("uses the first X-Forwarded-For entry (Railway puts the caller first)", () => {
    expect(from({ "x-forwarded-for": "203.0.113.9, 10.0.0.2, 10.0.0.3" })).toBe("ip:203.0.113.9");
    expect(from({ "x-forwarded-for": "  198.51.100.4  " })).toBe("ip:198.51.100.4");
  });

  it("accepts IPv6 and strips ports and brackets", () => {
    expect(from({ "x-forwarded-for": "2001:DB8::1" })).toBe("ip:2001:db8::1");
    expect(from({ "x-forwarded-for": "[2001:db8::1]:443" })).toBe("ip:2001:db8::1");
    expect(from({ "x-forwarded-for": "203.0.113.9:51234" })).toBe("ip:203.0.113.9");
    expect(from({ "x-forwarded-for": "::ffff:203.0.113.9" })).toBe("ip:::ffff:203.0.113.9");
  });

  it("falls back to X-Real-IP, then unknown", () => {
    expect(from({ "x-real-ip": "192.0.2.7" })).toBe("ip:192.0.2.7");
    expect(from({ "x-forwarded-for": "", "x-real-ip": "192.0.2.7" })).toBe("ip:192.0.2.7");
    expect(from({})).toBe("ip:unknown");
  });

  it("ignores values that don't look like an address", () => {
    expect(from({ "x-forwarded-for": "evil:key:injection" })).toBe("ip:unknown");
    expect(from({ "x-forwarded-for": "<script>", "x-real-ip": "192.0.2.7" })).toBe("ip:192.0.2.7");
    expect(from({ "x-forwarded-for": "unknown" })).toBe("ip:unknown");
    expect(from({ "x-forwarded-for": "1234" })).toBe("ip:unknown");
  });

  it("caps the length so forged headers can't mint huge keys", () => {
    expect(from({ "x-forwarded-for": "1".repeat(40) + "." + "2".repeat(40) })).toBe("ip:unknown");
    expect(from({ "x-forwarded-for": "a:".repeat(40) })).toBe("ip:unknown");
  });
});
