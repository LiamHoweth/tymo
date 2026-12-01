/**
 * Wire format for the company API. JSON, except that Date values survive the
 * trip as {"$date": "<ISO>"} so engine results keep their types. Pure (no
 * server-only) so it is unit tested directly.
 */

export const API_PATH = "/api/company/v1";
export const KEY_HEADER = "authorization";
export const SESSION_HEADER = "x-tymo-staff-session";
export const CLIENT_KEY_HEADER = "x-tymo-client-key";

export type ApiErrorCode =
  | "unauthorized" // missing or invalid company credential
  | "forbidden" // credential does not cover this tenant or operation
  | "unknown_op"
  | "bad_request"
  | "signed_out" // staff op without a valid staff session
  | "owner_only" // staff op that needs the owner role
  | "permission" // engine PermissionError
  | "internal";

export interface ApiErrorBody {
  ok: false;
  error: { code: ApiErrorCode; message: string; permission?: string };
}
export interface ApiOkBody {
  ok: true;
  result: unknown;
}

export function encode(value: unknown): string {
  return JSON.stringify(value, function replacer(this: Record<string, unknown>, key: string, v: unknown) {
    const raw = this[key];
    if (raw instanceof Date) return { $date: Number.isNaN(raw.getTime()) ? null : raw.toISOString() };
    if (typeof v === "bigint") return v.toString();
    return v;
  });
}

export function decode<T = unknown>(text: string): T {
  return JSON.parse(text, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === "$date") return v.$date === null ? new Date(NaN) : new Date(v.$date);
    }
    return v;
  }) as T;
}

/** Thrown by the client for any non-ok answer. */
export class TymoApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly permission?: string;
  constructor(code: ApiErrorCode, message: string, status: number, permission?: string) {
    super(message);
    this.name = "TymoApiError";
    this.code = code;
    this.status = status;
    this.permission = permission;
  }
}
