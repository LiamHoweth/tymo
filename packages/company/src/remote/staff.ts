import "server-only";
import type * as engine from "../staff";
import type * as pub from "../public";
import { staffOp } from "./make";

/**
 * Staff engine over the company API (company services). Same signatures as
 * @tymo/company/staff; the ctx argument is ignored and Tymo services uses
 * the signed-in session instead.
 */
type E = typeof engine;

/** The signed-in staff member's facility (public view). The argument is ignored. */
export const getFacility = staffOp<(ctx: unknown) => ReturnType<(typeof pub)["getFacility"]>>("staff.getFacility");
export const getApprovalQueue = staffOp<E["getApprovalQueue"]>("staff.getApprovalQueue");
export const approveBooking = staffOp<E["approveBooking"]>("staff.approveBooking");
export const declineBooking = staffOp<E["declineBooking"]>("staff.declineBooking");
export const cancelBooking = staffOp<E["cancelBooking"]>("staff.cancelBooking");
export const getBookingDetail = staffOp<E["getBookingDetail"]>("staff.getBookingDetail");
export const saveStaffNotes = staffOp<E["saveStaffNotes"]>("staff.saveStaffNotes");
export const resendCustomerLink = staffOp<E["resendCustomerLink"]>("staff.resendCustomerLink");
export const getCalendarDay = staffOp<E["getCalendarDay"]>("staff.getCalendarDay");
export const getCalendarWeek = staffOp<E["getCalendarWeek"]>("staff.getCalendarWeek");
export const previewBlock = staffOp<E["previewBlock"]>("staff.previewBlock");
export const createBlock = staffOp<E["createBlock"]>("staff.createBlock");
export const removeBlock = staffOp<E["removeBlock"]>("staff.removeBlock");
export const listBlocks = staffOp<E["listBlocks"]>("staff.listBlocks");
export const getSetupChecklist = staffOp<E["getSetupChecklist"]>("staff.getSetupChecklist");
export const confirmFieldsAndPrices = staffOp<E["confirmFieldsAndPrices"]>("staff.confirmFieldsAndPrices");
export const setBookingsEnabled = staffOp<E["setBookingsEnabled"]>("staff.setBookingsEnabled");
export const getSettings = staffOp<E["getSettings"]>("staff.getSettings");
export const updateResourcePrice = staffOp<E["updateResourcePrice"]>("staff.updateResourcePrice");
export const inviteStaff = staffOp<E["inviteStaff"]>("staff.inviteStaff");
