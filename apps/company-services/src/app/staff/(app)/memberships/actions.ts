"use server";

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { z } from "zod";
import type { FinanceActionResult } from "@tymo/shared/payments";
import { requireStaff } from "@tymo/platform/auth/remote";
import { can } from "@tymo/platform/auth/permissions";
import {
  archivePlan,
  cancelMembership,
  createPlan,
  resumeMembership,
  simulateMembershipRenewal,
  updatePlan,
} from "@tymo/company/remote/memberships";
import { parsePlanForm, type PlanFormState } from "@/components/staff/memberships/model";
import { facilityCurrency } from "../_lib/currency";

const id = z.string().trim().min(1).max(100);

const notFound: FinanceActionResult = { ok: false, error: "not_found", message: "That couldn't be found. Refresh and try again." };
const ownerOnlyPlans: FinanceActionResult = { ok: false, error: "forbidden", message: "Only the owner can change plans." };
const ownerOnlyMembers: FinanceActionResult = { ok: false, error: "forbidden", message: "Only the owner can change a membership." };

/** Members, renewals and MRR show on both the members and payments pages. */
function refreshMembers() {
  revalidatePath("/staff/memberships", "layout");
  revalidatePath("/staff/payments", "layout");
}

function failed(err: unknown, what: string): FinanceActionResult {
  // A lapsed session redirects to sign in; let Next handle it.
  unstable_rethrow(err);
  console.error(`[memberships] ${what} failed`, err);
  return { ok: false, error: "unavailable", message: "Something went wrong on our side. Nothing changed. Try again in a moment." };
}

function text(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === "string" ? v : "";
}

/** Owner: create a plan, or edit one when planId is set. Prices are typed text parsed in the facility currency. */
export async function savePlanAction(_prev: PlanFormState, form: FormData): Promise<PlanFormState> {
  const session = await requireStaff();
  if (!can(session.role, "plans.manage")) return ownerOnlyPlans;

  const currency = await facilityCurrency(session);
  const parsed = parsePlanForm(
    {
      name: text(form, "name"),
      description: text(form, "description"),
      price: text(form, "price"),
      interval: text(form, "interval"),
      intervalCount: text(form, "intervalCount"),
    },
    currency,
  );
  if (!parsed.ok) return { ok: false, message: parsed.message, fieldErrors: parsed.fieldErrors };

  const planId = text(form, "planId").trim();
  if (planId && !id.safeParse(planId).success) return notFound;

  try {
    const result = planId ? await updatePlan(session, planId, parsed.input) : await createPlan(session, parsed.input);
    refreshMembers();
    return { ok: result.ok, message: result.message };
  } catch (err) {
    return failed(err, "save plan");
  }
}

/** Owner: stop selling a plan. Current members keep renewing. */
export async function archivePlanAction(_prev: FinanceActionResult | null, form: FormData): Promise<FinanceActionResult> {
  const session = await requireStaff();
  if (!can(session.role, "plans.manage")) return ownerOnlyPlans;
  const planId = id.safeParse(form.get("planId"));
  if (!planId.success) return notFound;
  try {
    const result = await archivePlan(session, planId.data);
    refreshMembers();
    return result;
  } catch (err) {
    return failed(err, "archive plan");
  }
}

/** Owner: put an archived plan back on sale. */
export async function restorePlanAction(_prev: FinanceActionResult | null, form: FormData): Promise<FinanceActionResult> {
  const session = await requireStaff();
  if (!can(session.role, "plans.manage")) return ownerOnlyPlans;
  const planId = id.safeParse(form.get("planId"));
  if (!planId.success) return notFound;
  try {
    const result = await updatePlan(session, planId.data, { active: true });
    refreshMembers();
    return result;
  } catch (err) {
    return failed(err, "restore plan");
  }
}

/** Owner: cancel at the end of the period (default) or now. Never refunds by itself. */
export async function cancelMembershipAction(_prev: FinanceActionResult | null, form: FormData): Promise<FinanceActionResult> {
  const session = await requireStaff();
  if (!can(session.role, "memberships.manage")) return ownerOnlyMembers;
  const membershipId = id.safeParse(form.get("membershipId"));
  const when = z.enum(["period_end", "now"]).safeParse(form.get("when"));
  if (!membershipId.success) return notFound;
  if (!when.success) return { ok: false, error: "invalid", message: "Choose when the membership ends." };
  try {
    const result = await cancelMembership(session, membershipId.data, { when: when.data });
    refreshMembers();
    return result;
  } catch (err) {
    return failed(err, "cancel membership");
  }
}

/** Owner: undo a pending cancel at the end of the period. */
export async function resumeMembershipAction(_prev: FinanceActionResult | null, form: FormData): Promise<FinanceActionResult> {
  const session = await requireStaff();
  if (!can(session.role, "memberships.manage")) return ownerOnlyMembers;
  const membershipId = id.safeParse(form.get("membershipId"));
  if (!membershipId.success) return notFound;
  try {
    const result = await resumeMembership(session, membershipId.data);
    refreshMembers();
    return result;
  } catch (err) {
    return failed(err, "resume membership");
  }
}

/** Owner, demo payments only: run the next renewal now as paid or failed. The engine refuses with real Stripe. */
export async function simulateRenewalAction(_prev: FinanceActionResult | null, form: FormData): Promise<FinanceActionResult> {
  const session = await requireStaff();
  if (!can(session.role, "memberships.manage")) return ownerOnlyMembers;
  const membershipId = id.safeParse(form.get("membershipId"));
  const outcome = z.enum(["paid", "failed"]).safeParse(form.get("outcome"));
  if (!membershipId.success) return notFound;
  if (!outcome.success) return { ok: false, error: "invalid", message: "Choose Paid or Failed." };
  try {
    const result = await simulateMembershipRenewal(session, membershipId.data, outcome.data);
    refreshMembers();
    return result;
  } catch (err) {
    return failed(err, "simulate renewal");
  }
}
