import type { Db } from "@tymo/db/client";

/**
 * STUB (owned by the memberships agent): demo membership plans, members and
 * their ledger rows for one seeded tenant. Called by seed.ts only when
 * sample data is requested (local dev and the demo), never for a real
 * facility. Fictional people only (public repo).
 */
export async function seedMemberships(db: Db, opts: { tenantId: string; now: Date; stripeAccountId: string | null }): Promise<void> {
  void db;
  void opts;
}
