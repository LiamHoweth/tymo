import "server-only";
import type * as engine from "../memberships";
import { publicOp, staffOp } from "./make";

/** Membership engine over the company API. Same signatures as @tymo/company/memberships. */
type E = typeof engine;

// Renter side (company web)
export const listPublicPlans = publicOp<E["listPublicPlans"]>("memberships.listPublicPlans");
export const startMembershipCheckout = publicOp<E["startMembershipCheckout"]>("memberships.startMembershipCheckout");
export const getPublicMembership = publicOp<E["getPublicMembership"]>("memberships.getPublicMembership");
export const createMembershipPortalUrl = publicOp<E["createMembershipPortalUrl"]>("memberships.createMembershipPortalUrl");
export const getFakeCheckout = publicOp<E["getFakeCheckout"]>("memberships.getFakeCheckout");
export const completeFakeCheckout = publicOp<E["completeFakeCheckout"]>("memberships.completeFakeCheckout");

// Staff side (company services)
export const listPlans = staffOp<E["listPlans"]>("memberships.listPlans");
export const createPlan = staffOp<E["createPlan"]>("memberships.createPlan");
export const updatePlan = staffOp<E["updatePlan"]>("memberships.updatePlan");
export const archivePlan = staffOp<E["archivePlan"]>("memberships.archivePlan");
export const listMemberships = staffOp<E["listMemberships"]>("memberships.listMemberships");
export const getMembership = staffOp<E["getMembership"]>("memberships.getMembership");
export const cancelMembership = staffOp<E["cancelMembership"]>("memberships.cancelMembership");
export const resumeMembership = staffOp<E["resumeMembership"]>("memberships.resumeMembership");
export const simulateMembershipRenewal = staffOp<E["simulateMembershipRenewal"]>("memberships.simulateMembershipRenewal");
