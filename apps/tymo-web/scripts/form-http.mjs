/**
 * Shared plumbing for the website's form endpoints (/api/quote and
 * /api/intake): same-origin check, per-client rate limit, bounded body
 * reads, and answers for both scripts (JSON) and native form posts (303).
 */
import { isIP } from "node:net";

const windowMs = 10 * 60 * 1000;
const attemptsPerWindow = 10;
const maxClientKeys = 4096;

/** A refused request: the HTTP status and the message the visitor sees. */
export class FormRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function sameOrigin(request, behindRailway) {
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  const host = (behindRailway && request.headers["x-forwarded-host"]) || request.headers.host;
  try {
    return origin === new URL(`${behindRailway ? "https" : "http"}://${host}`).origin;
  } catch {
    return false;
  }
}

/**
 * Returns `retryAfter(request)`: 0 while the client is under `attempts` (10
 * by default) per 10 minutes, otherwise the seconds until the window resets.
 * Behind Railway the client is the edge's X-Real-IP.
 */
export function createRateLimiter(behindRailway, attempts = attemptsPerWindow) {
  const counts = new Map();
  let windowEnd = 0;

  return function retryAfter(request) {
    const now = Date.now();
    if (now >= windowEnd) {
      counts.clear();
      windowEnd = now + windowMs;
    }
    const edgeIp = behindRailway && request.headers["x-real-ip"];
    const key = typeof edgeIp === "string" && isIP(edgeIp) ? edgeIp : request.socket.remoteAddress;
    const count = counts.get(key) ?? 0;
    if (count >= attempts || (count === 0 && counts.size >= maxClientKeys)) {
      return Math.ceil((windowEnd - now) / 1000);
    }
    counts.set(key, count + 1);
    return 0;
  };
}

/** The request's media type without parameters, lowercased ("multipart/form-data"). */
export function mediaType(request) {
  return request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
}

/** The whole request body, refused with 413 and `tooLarge` past `limit` bytes. */
export async function readBody(request, limit, tooLarge) {
  if (Number(request.headers["content-length"]) > limit) throw new FormRequestError(413, tooLarge);
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new FormRequestError(413, tooLarge);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

const formMediaTypes = new Set(["application/x-www-form-urlencoded", "multipart/form-data"]);

/**
 * A urlencoded or multipart form's text fields as a Map. Files, fields not in
 * `fields` and repeated fields are refused with 400 `invalidField`, except a
 * field in `repeatable`, which keeps its first non-blank value. `messages`:
 * { wrongType (415), tooLarge (413), unreadable (400), invalidField (400) }.
 */
export async function readTextForm(request, { fields, repeatable = new Set(), limit, messages }) {
  if (!formMediaTypes.has(mediaType(request))) throw new FormRequestError(415, messages.wrongType);
  const body = await readBody(request, limit, messages.tooLarge);
  let parsed;
  try {
    parsed = await new Request("http://form.invalid/", {
      method: "POST",
      headers: { "content-type": request.headers["content-type"] },
      body,
    }).formData();
  } catch {
    throw new FormRequestError(400, messages.unreadable);
  }
  const form = new Map();
  for (const [key, value] of parsed) {
    if (typeof value !== "string" || !fields.has(key)) throw new FormRequestError(400, messages.invalidField);
    if (form.has(key)) {
      if (!repeatable.has(key)) throw new FormRequestError(400, messages.invalidField);
      if (!form.get(key).trim()) form.set(key, value);
      continue;
    }
    form.set(key, value);
  }
  return form;
}

export function sendJson(response, status, body, extraHeaders = {}, head = false) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  }).end(head ? undefined : JSON.stringify(body));
}

/**
 * Answers a form post: JSON for scripts, or for a browser that posted the
 * form natively (prefers HTML) a 303 to `redirects.sent` or `redirects.error`.
 */
export function formResult(request, response, status, body, extraHeaders, redirects) {
  const accept = request.headers.accept?.toLowerCase() ?? "";
  // Answered before the body was read: close rather than drain it.
  const headers = request.complete ? extraHeaders : { ...extraHeaders, connection: "close" };
  if (accept.includes("text/html") && !accept.includes("application/json")) {
    response.writeHead(303, {
      ...headers,
      "cache-control": "no-store",
      location: body.ok ? redirects.sent : redirects.error,
    }).end();
    return;
  }
  sendJson(response, status, body, headers);
}
