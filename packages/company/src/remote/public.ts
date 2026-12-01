import "server-only";
import type * as engine from "../public";
import { publicOp } from "./make";

/** Renter booking engine over the company API (company web). Same signatures as @tymo/company/public. */
type E = typeof engine;

export const getFacility = publicOp<E["getFacility"]>("public.getFacility");
export const getFieldGroups = publicOp<E["getFieldGroups"]>("public.getFieldGroups");
export const getDateChips = publicOp<E["getDateChips"]>("public.getDateChips");
export const getDayAvailability = publicOp<E["getDayAvailability"]>("public.getDayAvailability");
export const startCheckout = publicOp<E["startCheckout"]>("public.startCheckout");
export const saveCheckoutDetails = publicOp<E["saveCheckoutDetails"]>("public.saveCheckoutDetails");
export const preparePayment = publicOp<E["preparePayment"]>("public.preparePayment");
export const submitRequest = publicOp<E["submitRequest"]>("public.submitRequest");
export const abandonCheckout = publicOp<E["abandonCheckout"]>("public.abandonCheckout");
export const getBookingByToken = publicOp<E["getBookingByToken"]>("public.getBookingByToken");
export const cancelByToken = publicOp<E["cancelByToken"]>("public.cancelByToken");
