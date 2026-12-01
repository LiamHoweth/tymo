import { unstable_rethrow } from "next/navigation";
import type { NextRequest } from "next/server";
import { getStaffSession } from "@tymo/platform/auth/remote";
import { PermissionError, can } from "@tymo/platform/auth/permissions";
import { rateLimit } from "@tymo/platform/security/rate-limit-remote";
import { exportTransactionsCsv } from "@tymo/company/remote/finance";
import { contentDisposition, parseTransactionFilters } from "@/components/staff/payments/model";

const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE, ...headers } });
}

/**
 * GET /staff/payments/export?q=&kind=&status=&from=&to=
 * Owner only: the filtered ledger (every page) as CSV. Same filters as the
 * Transactions page. Ten exports per person per ten minutes.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const session = await getStaffSession();
  if (!session) return text(401, "Sign in to export payments.");
  if (!can(session.role, "finance.export")) return text(403, "Only the owner can export payments.");

  const limit = await rateLimit(`export:user:${session.userId}`, { limit: 10, windowSeconds: 600 });
  if (!limit.ok) {
    const minutes = Math.max(1, Math.ceil(limit.retryAfterSeconds / 60));
    return text(429, `Too many exports. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, {
      "Retry-After": String(limit.retryAfterSeconds),
    });
  }

  // Every page: the engine ignores paging for exports, and none is passed.
  const { page, ...filters } = parseTransactionFilters(request.nextUrl.searchParams);
  void page;

  try {
    const { filename, csv } = await exportTransactionsCsv(session, filters);
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": contentDisposition(filename),
        ...NO_STORE,
      },
    });
  } catch (err) {
    unstable_rethrow(err);
    if (err instanceof PermissionError) return text(403, "Only the owner can export payments.");
    console.error("[payments] export failed", err);
    return text(500, "The export didn't work. Try again in a moment.");
  }
}
