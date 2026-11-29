import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@tymo/platform/email/notify", () => ({ notify: vi.fn(async () => {}) }));

import { eq } from "drizzle-orm";
import { env } from "@tymo/shared/env";
import { tenants } from "@tymo/db/schema";
import { setPaymentProviderForTests } from "@tymo/platform/payments";
import { createOnboardingUrl, refreshConnectStatus, walletDomain } from "@tymo/platform/payments/connect";
import { fakePaymentProvider } from "@tymo/platform/payments/fake";
import { resetAndSeed, setupTestDb, teardownTestDb, type DbHandle, type SeedResult } from "./helpers/db";
import { stubStripeProvider } from "./helpers/payments";

const NOW = new Date("2026-12-01T15:00:00Z");
const mutableEnv = env as { companyWebUrl: string };
const originalWebUrl = env.companyWebUrl;

let h: DbHandle;
let seeded: SeedResult;

beforeAll(async () => {
  h = await setupTestDb();
});
beforeEach(async () => {
  vi.setSystemTime(NOW);
  seeded = await resetAndSeed(h, { now: NOW });
});
afterEach(() => {
  mutableEnv.companyWebUrl = originalWebUrl;
  setPaymentProviderForTests(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await teardownTestDb(h);
});

async function tenantRow() {
  const [t] = await h.db.select().from(tenants).where(eq(tenants.id, seeded.redbud.tenantId));
  return t;
}

describe("Connect", () => {
  it("only registers real public domains for wallets", () => {
    expect(walletDomain("https://book.redbud.example")).toBe("book.redbud.example");
    expect(walletDomain("https://company-web-production.up.railway.app/book")).toBe("company-web-production.up.railway.app");
    expect(walletDomain("http://localhost:3000")).toBeNull();
    expect(walletDomain("http://127.0.0.1:3000")).toBeNull();
    expect(walletDomain("http://company-web.railway.internal:8080")).toBeNull();
    expect(walletDomain("not a url")).toBeNull();
  });

  it("creates the account in the facility's country and currency", async () => {
    await h.db.update(tenants).set({ stripeAccountId: null, country: "CA", currency: "cad" }).where(eq(tenants.id, seeded.redbud.tenantId));
    const create = vi.spyOn(fakePaymentProvider, "createConnectedAccount");
    const url = await createOnboardingUrl(seeded.redbud.tenantId);
    expect(url).toMatch(/fake_onboarding=done/);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ country: "CA", currency: "cad", tenantId: seeded.redbud.tenantId }));
    expect((await tenantRow()).stripeAccountId).toMatch(/^acct_fake_/);
  });

  it("refreshes every status column and registers the wallet domain once charges work", async () => {
    mutableEnv.companyWebUrl = "https://book.redbud.example";
    const register = vi.fn(async () => ({ ok: true }));
    setPaymentProviderForTests(
      stubStripeProvider({
        registerWalletDomain: register,
        getAccountStatus: async () => ({
          chargesEnabled: true,
          detailsSubmitted: true,
          payoutsEnabled: false,
          requirementsDue: ["external_account"],
          disabledReason: null,
        }),
      }),
    );
    await refreshConnectStatus(seeded.redbud.tenantId);
    const t = await tenantRow();
    expect(t).toMatchObject({ stripeChargesEnabled: true, stripePayoutsEnabled: false, stripeRequirementsDue: ["external_account"], stripeDisabledReason: null });
    expect(t.stripeAccountSyncedAt?.toISOString()).toBe(NOW.toISOString());
    expect(register).toHaveBeenCalledWith({ stripeAccountId: "acct_fake_redbud", domain: "book.redbud.example" });
    expect(t.stripeWalletDomainAt).not.toBeNull();
    await refreshConnectStatus(seeded.redbud.tenantId);
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("never lets wallet registration break onboarding", async () => {
    mutableEnv.companyWebUrl = "https://book.redbud.example";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setPaymentProviderForTests(
      stubStripeProvider({
        registerWalletDomain: async () => {
          throw new Error("domain verification failed");
        },
      }),
    );
    const status = await refreshConnectStatus(seeded.redbud.tenantId);
    expect(status?.chargesEnabled).toBe(true);
    expect((await tenantRow()).stripeWalletDomainAt).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it("skips wallet registration for a local company website", async () => {
    mutableEnv.companyWebUrl = "http://localhost:3000";
    const register = vi.fn(async () => ({ ok: true }));
    setPaymentProviderForTests(stubStripeProvider({ registerWalletDomain: register }));
    await refreshConnectStatus(seeded.redbud.tenantId);
    expect(register).not.toHaveBeenCalled();
  });
});
