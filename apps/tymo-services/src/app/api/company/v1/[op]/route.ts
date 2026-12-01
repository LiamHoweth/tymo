import { handleCompanyApi } from "@tymo/company/api-server";
import { SESSION_HEADER, decode, encode } from "@tymo/platform/api/wire";

/**
 * POST /api/company/v1/<op>: the company API. Company web and staff apps in
 * other Railway projects call this over HTTPS with their own credential
 * (Authorization: Bearer <TYMO_API_KEY>). Policy lives in
 * @tymo/company/api-server; this route is transport only.
 */
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256 * 1024;
const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };

export async function POST(request: Request, { params }: { params: Promise<{ op: string }> }): Promise<Response> {
  const { op } = await params;
  const auth = request.headers.get("authorization") ?? "";
  const key = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null;

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return new Response(encode({ ok: false, error: { code: "bad_request", message: "Request too large." } }), { status: 413, headers });
  }
  let args: unknown = [];
  try {
    args = text ? (decode<{ args?: unknown }>(text).args ?? []) : [];
  } catch {
    return new Response(encode({ ok: false, error: { code: "bad_request", message: "Body must be JSON." } }), { status: 400, headers });
  }

  const { status, body } = await handleCompanyApi({ op, key, session: request.headers.get(SESSION_HEADER), args });
  return new Response(encode(body), { status, headers });
}
