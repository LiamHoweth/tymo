/**
 * Financial permissions by staff role, enforced server-side by every engine
 * function that reads or moves money. UI hides what a role can't do, but
 * the check here is the one that counts. Pure (no server-only) so the UI
 * and tests can import it.
 *
 * | Permission              | Owner | Staff |
 * | ----------------------- | ----- | ----- |
 * | finance.view            |  yes  |  no   |  revenue, fees, payouts, disputes, transactions
 * | finance.export          |  yes  |  no   |  CSV export
 * | finance.refund_full     |  yes  |  yes  |  full refund when cancelling a booking (v1 rule)
 * | finance.refund_partial  |  yes  |  no   |  partial or no refund; refunds outside a booking cancel
 * | finance.reconcile       |  yes  |  no   |  "Sync with Stripe"
 * | payouts.manage          |  yes  |  no   |  Connect onboarding, payout details
 * | memberships.view        |  yes  |  yes  |  member list and status (front desk check-in)
 * | memberships.manage      |  yes  |  no   |  cancel or resume a membership
 * | plans.manage            |  yes  |  no   |  create, edit, archive membership plans
 */
import type { StaffRole } from "@tymo/shared/types";

export type FinancialPermission =
  | "finance.view"
  | "finance.export"
  | "finance.refund_full"
  | "finance.refund_partial"
  | "finance.reconcile"
  | "payouts.manage"
  | "memberships.view"
  | "memberships.manage"
  | "plans.manage";

const MATRIX: Record<StaffRole, ReadonlySet<FinancialPermission>> = {
  owner: new Set<FinancialPermission>([
    "finance.view",
    "finance.export",
    "finance.refund_full",
    "finance.refund_partial",
    "finance.reconcile",
    "payouts.manage",
    "memberships.view",
    "memberships.manage",
    "plans.manage",
  ]),
  staff: new Set<FinancialPermission>(["finance.refund_full", "memberships.view"]),
};

export function can(role: StaffRole | null | undefined, permission: FinancialPermission): boolean {
  if (!role) return false;
  return MATRIX[role]?.has(permission) ?? false;
}

/** Every permission a role has (for UI and docs). */
export function permissionsFor(role: StaffRole): FinancialPermission[] {
  return [...(MATRIX[role] ?? [])];
}

export class PermissionError extends Error {
  readonly permission: FinancialPermission;
  constructor(permission: FinancialPermission) {
    super(`Not allowed: ${permission}`);
    this.name = "PermissionError";
    this.permission = permission;
  }
}

/** Throw PermissionError unless the role has the permission. */
export function assertCan(role: StaffRole | null | undefined, permission: FinancialPermission): void {
  if (!can(role, permission)) throw new PermissionError(permission);
}
