import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { companyUrls } from "@tymo/shared/company-clients";
import { withSystem } from "@tymo/db";
import { tenants } from "@tymo/db/schema";
import { getPaymentProvider } from "./index";
import type { ConnectedAccountStatus } from "./types";

/**
 * Connect onboarding for one facility (owner only; callers check the role).
 * Creates the connected account on first use and stores its id, then
 * returns a fresh, short-lived onboarding link. Links expire within
 * minutes, so they are only ever used as an immediate redirect.
 */
export async function createOnboardingUrl(tenantId: string): Promise<string> {
  const provider = await getPaymentProvider();
  const tenant = await loadTenant(tenantId);
  let stripeAccountId = tenant.stripeAccountId;

  // Demo seeds store a fake-provider id. Once real Stripe is switched on,
  // replace it with a real connected account instead of reusing it.
  if (stripeAccountId && provider.mode === "stripe" && stripeAccountId.startsWith("acct_fake_")) {
    const placeholder = stripeAccountId;
    await withSystem((tx) =>
      tx
        .update(tenants)
        .set({
          stripeAccountId: null,
          stripeChargesEnabled: false,
          stripeDetailsSubmitted: false,
          stripePayoutsEnabled: false,
          stripeRequirementsDue: [],
          stripeDisabledReason: null,
          stripeAccountSyncedAt: null,
          stripeWalletDomainAt: null,
          stripePortalConfigurationId: null,
        })
        .where(and(eq(tenants.id, tenantId), eq(tenants.stripeAccountId, placeholder))),
    );
    stripeAccountId = null;
  }

  if (!stripeAccountId) {
    const created = await provider.createConnectedAccount({
      tenantId,
      legalName: tenant.legalName || tenant.name,
      email: tenant.contactEmail,
      websiteUrl: `${companyUrls(tenant.slug).web}/book/${tenant.slug}`,
      statementDescriptor: tenant.statementDescriptor,
      country: tenant.country,
      currency: tenant.currency,
    });
    // Save only if nobody else saved one meanwhile; then use whatever is stored.
    await withSystem((tx) =>
      tx
        .update(tenants)
        .set({ stripeAccountId: created.stripeAccountId })
        .where(and(eq(tenants.id, tenantId), isNull(tenants.stripeAccountId))),
    );
    stripeAccountId = (await loadTenant(tenantId)).stripeAccountId ?? created.stripeAccountId;
  }

  const staffUrl = companyUrls(tenant.slug).staff;
  const { url } = await provider.createOnboardingLink({
    stripeAccountId,
    refreshUrl: `${staffUrl}/api/stripe/connect/start`,
    returnUrl: `${staffUrl}/api/stripe/connect/return`,
  });
  return url;
}

/**
 * Pull the account's current status from the provider into the tenant's
 * columns. Once charges are enabled, registers the company website domain
 * for Apple Pay / Google Pay (once); a failure there never breaks
 * onboarding, it is retried on the next refresh.
 */
export async function refreshConnectStatus(tenantId: string): Promise<ConnectedAccountStatus | null> {
  const tenant = await loadTenant(tenantId);
  if (!tenant.stripeAccountId) return null;
  const stripeAccountId = tenant.stripeAccountId;
  const provider = await getPaymentProvider();
  const status = await provider.getAccountStatus({ stripeAccountId });
  const now = new Date();
  await withSystem((tx) =>
    tx
      .update(tenants)
      .set({
        stripeChargesEnabled: status.chargesEnabled,
        stripeDetailsSubmitted: status.detailsSubmitted,
        stripePayoutsEnabled: status.payoutsEnabled,
        stripeRequirementsDue: status.requirementsDue ?? [],
        stripeDisabledReason: status.disabledReason ?? null,
        stripeAccountSyncedAt: now,
      })
      .where(and(eq(tenants.id, tenantId), eq(tenants.stripeAccountId, stripeAccountId))),
  );

  if (status.chargesEnabled && !tenant.stripeWalletDomainAt) {
    const domain = walletDomain(companyUrls(tenant.slug).web);
    if (domain) {
      try {
        const res = await provider.registerWalletDomain({ stripeAccountId, domain });
        if (res.ok) {
          await withSystem((tx) =>
            tx
              .update(tenants)
              .set({ stripeWalletDomainAt: new Date() })
              .where(and(eq(tenants.id, tenantId), eq(tenants.stripeAccountId, stripeAccountId))),
          );
        } else {
          console.warn(`[stripe] wallet domain ${domain} not registered for ${tenantId}: ${res.message ?? "no reason given"}`);
        }
      } catch (err) {
        console.warn(`[stripe] wallet domain ${domain} registration failed for ${tenantId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return status;
}

/**
 * Host to register for Apple Pay / Google Pay, or null when the company
 * website runs somewhere wallets can't verify (localhost, private network).
 */
export function walletDomain(companyWebUrl: string): string | null {
  let host: string;
  try {
    host = new URL(companyWebUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host || host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]" || host === "::1") return null;
  if (host.endsWith(".railway.internal") || host.endsWith(".internal") || host.endsWith(".local")) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null; // Stripe needs a domain name, not an IP.
  return host;
}

async function loadTenant(tenantId: string) {
  const [tenant] = await withSystem((tx) =>
    tx
      .select({
        id: tenants.id,
        slug: tenants.slug,
        name: tenants.name,
        legalName: tenants.legalName,
        contactEmail: tenants.contactEmail,
        statementDescriptor: tenants.statementDescriptor,
        stripeAccountId: tenants.stripeAccountId,
        country: tenants.country,
        currency: tenants.currency,
        stripeWalletDomainAt: tenants.stripeWalletDomainAt,
      })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1),
  );
  if (!tenant) throw new Error(`Tenant ${tenantId} not found`);
  return tenant;
}
