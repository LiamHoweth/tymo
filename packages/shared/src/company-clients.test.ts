import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { companyUrls, sha256Hex } = await import("./company-clients");
const { env } = await import("./env");

const original = process.env.TYMO_API_CLIENTS;

afterEach(() => {
  if (original === undefined) delete process.env.TYMO_API_CLIENTS;
  else process.env.TYMO_API_CLIENTS = original;
});

describe("companyUrls", () => {
  it("uses the configured client URL for its tenant and the env defaults for any other", () => {
    process.env.TYMO_API_CLIENTS = JSON.stringify([
      {
        id: "cedar-web-test",
        app: "web",
        tenants: ["cedar"],
        url: "https://cedar.example.test/",
        keySha256: sha256Hex("tymo_cedar-web-test_not-a-real-secret-0000"),
      },
    ]);

    // Configured web client wins (trailing slash trimmed); no staff client falls back.
    expect(companyUrls("cedar")).toEqual({ web: "https://cedar.example.test", staff: env.companyServicesUrl });
    expect(companyUrls("redbud")).toEqual({ web: env.companyWebUrl, staff: env.companyServicesUrl });
    expect(companyUrls(null)).toEqual({ web: env.companyWebUrl, staff: env.companyServicesUrl });
  });
});
