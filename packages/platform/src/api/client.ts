import "server-only";
import { DEV_API_KEY } from "@tymo/shared/company-clients";
import { PermissionError, type FinancialPermission } from "@tymo/platform/auth/permissions";
import type { ApiOp } from "./ops";
import { API_PATH, SESSION_HEADER, TymoApiError, decode, encode, type ApiErrorBody, type ApiOkBody } from "./wire";

/**
 * Company app side of the company API. Company web and company services
 * call Tymo services with their own credential:
 *   TYMO_API_URL  Tymo services base URL (https://… across projects)
 *   TYMO_API_KEY  this app's key, "tymo_<client id>_<secret>"
 * Development defaults to http://localhost:3002 and the local dev key.
 * Company apps hold no database URL and no provider secrets.
 */
const isProduction = process.env.NODE_ENV === "production";
const TIMEOUT_MS = 20_000;

export function companyApiConfig(): { url: string; key: string } {
  const url = (process.env.TYMO_API_URL || (isProduction ? "" : "http://localhost:3002")).replace(/\/+$/, "");
  const key = process.env.TYMO_API_KEY || (isProduction ? "" : DEV_API_KEY);
  return { url, key };
}

/**
 * Call one company API operation. Throws PermissionError for engine
 * permission refusals (so existing `instanceof PermissionError` handling
 * keeps working) and TymoApiError for everything else.
 */
export async function callTymo<T = unknown>(op: ApiOp, args: unknown[], opts: { session?: string | null } = {}): Promise<T> {
  const { url, key } = companyApiConfig();
  if (!url || !key) {
    throw new TymoApiError("unauthorized", "TYMO_API_URL and TYMO_API_KEY must be set on this service.", 0);
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
  };
  if (opts.session) headers[SESSION_HEADER] = opts.session;

  let res: Response;
  try {
    res = await fetch(`${url}${API_PATH}/${op}`, {
      method: "POST",
      headers,
      body: encode({ args }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new TymoApiError("internal", `Tymo services is unreachable (${op}): ${err instanceof Error ? err.message : String(err)}`, 0);
  }
  let body: ApiOkBody | ApiErrorBody;
  try {
    body = decode<ApiOkBody | ApiErrorBody>(await res.text());
  } catch {
    throw new TymoApiError("internal", `Tymo services sent an unreadable answer to ${op} (HTTP ${res.status}).`, res.status);
  }
  if (body.ok) return body.result as T;
  const { code, message, permission } = body.error;
  if (code === "permission" && permission) throw new PermissionError(permission as FinancialPermission);
  throw new TymoApiError(code, message, res.status, permission);
}
