import "server-only";
import { cache } from "react";
import * as engine from "@tymo/company/remote/memberships";

/**
 * The membership pages' door to the engine. Reads are wrapped in React
 * cache() so a page and its metadata share one query per request.
 */
export const listPublicPlans = cache(async (slug: string) => engine.listPublicPlans(slug));

export const getPublicMembership = cache(async (slug: string, token: string, checkoutSessionId?: string) =>
  engine.getPublicMembership(slug, token, { checkoutSessionId }),
);

export const getFakeCheckout = cache(async (sessionId: string) => engine.getFakeCheckout(sessionId));

export const { startMembershipCheckout, createMembershipPortalUrl, completeFakeCheckout } = engine;

/**
 * For entry links on landing pages: true when the facility sells at least
 * one plan. Never throws, so a membership problem can't break booking pages.
 */
export async function hasPublicPlans(slug: string): Promise<boolean> {
  try {
    const result = await listPublicPlans(slug);
    return !!result && result.plans.length > 0;
  } catch {
    return false;
  }
}
