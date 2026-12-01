import "server-only";
import type * as engine from "../finance";
import type * as connect from "@tymo/platform/payments/connect";
import { staffOp } from "./make";

/**
 * Payments engine over the company API (company services). Same signatures
 * as @tymo/company/finance and the Connect helpers; the first argument
 * (ctx or tenant id) is ignored and Tymo services uses the session.
 */
type E = typeof engine;

export const getFinanceSummary = staffOp<E["getFinanceSummary"]>("finance.getFinanceSummary");
export const listTransactions = staffOp<E["listTransactions"]>("finance.listTransactions");
export const getTransaction = staffOp<E["getTransaction"]>("finance.getTransaction");
export const refundTransaction = staffOp<E["refundTransaction"]>("finance.refundTransaction");
export const exportTransactionsCsv = staffOp<E["exportTransactionsCsv"]>("finance.exportTransactionsCsv");
export const listPayouts = staffOp<E["listPayouts"]>("finance.listPayouts");
export const listDisputes = staffOp<E["listDisputes"]>("finance.listDisputes");
export const getConnectStatus = staffOp<E["getConnectStatus"]>("finance.getConnectStatus");
export const syncWithStripe = staffOp<E["syncWithStripe"]>("finance.syncWithStripe");
export const createOnboardingUrl = staffOp<(typeof connect)["createOnboardingUrl"]>("connect.createOnboardingUrl");
export const refreshConnectStatus = staffOp<(typeof connect)["refreshConnectStatus"]>("connect.refreshConnectStatus");
