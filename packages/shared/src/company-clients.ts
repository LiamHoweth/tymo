import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { env } from "./env";

/**
 * Company API clients: one credential per company app per environment.
 *
 * Tymo services reads TYMO_API_CLIENTS, a JSON array of
 *   { "id": "advance-web-prod", "app": "web" | "staff", "tenants": ["redbud"],
 *     "url": "https://…", "keySha256": "<hex>", "demo": false }
 * The company app holds the matching key in TYMO_API_KEY
 * ("tymo_<id>_<secret>"); only its sha256 lives here. Remove an entry to
 * revoke that one credential. `url` is the app's public base URL and is the
 * single place Tymo learns where a tenant's booking pages (app "web") and
 * staff app (app "staff") live, for emails, redirects and Stripe links.
 *
 * Development without TYMO_API_CLIENTS accepts one local key
 * (DEV_API_KEY) for every app and tenant. Production never does.
 */
export type CompanyApp = "web" | "staff";

export interface CompanyClient {
  id: string;
  app: CompanyApp;
  /** Tenant slugs this credential may act for ("*" only in development). */
  tenants: string[];
  /** Public base URL of the calling app, no trailing slash. */
  url: string;
  keySha256: string;
  /** May use demo-only operations (one-tap demo sign-in). */
  demo: boolean;
}

export const DEV_API_KEY = "tymo_dev_local-development-key";

const ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const KEY_RE = /^tymo_([a-z0-9][a-z0-9-]{1,62})_([A-Za-z0-9_-]{16,128})$/;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Parse and validate TYMO_API_CLIENTS. Invalid entries are dropped with a log line (never the hash). */
export function parseCompanyClients(raw: string | undefined): CompanyClient[] {
  if (!raw || !raw.trim()) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    console.error("[api] TYMO_API_CLIENTS is not valid JSON; no company clients are configured");
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: CompanyClient[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    const c = item as Partial<CompanyClient>;
    const ok =
      typeof c.id === "string" &&
      ID_RE.test(c.id) &&
      (c.app === "web" || c.app === "staff") &&
      Array.isArray(c.tenants) &&
      c.tenants.length > 0 &&
      c.tenants.every((t) => typeof t === "string" && /^[a-z0-9-]{1,64}$/.test(t)) &&
      typeof c.url === "string" &&
      /^https?:\/\/[^\s]+$/.test(c.url) &&
      typeof c.keySha256 === "string" &&
      /^[0-9a-f]{64}$/.test(c.keySha256);
    if (!ok || seen.has(c.id!)) {
      console.error(`[api] ignoring an invalid company client entry${typeof c.id === "string" ? ` (${c.id})` : ""}`);
      continue;
    }
    seen.add(c.id!);
    out.push({
      id: c.id!,
      app: c.app!,
      tenants: c.tenants!,
      url: c.url!.replace(/\/+$/, ""),
      keySha256: c.keySha256!,
      demo: c.demo === true,
    });
  }
  return out;
}

function devClients(): CompanyClient[] {
  const keySha256 = sha256Hex(DEV_API_KEY);
  return [
    { id: "dev", app: "web", tenants: ["*"], url: env.companyWebUrl, keySha256, demo: true },
    { id: "dev", app: "staff", tenants: ["*"], url: env.companyServicesUrl, keySha256, demo: true },
  ];
}

let cached: { raw: string | undefined; clients: CompanyClient[] } | null = null;

/** Configured clients (re-parsed only when the variable changes, e.g. in tests). */
export function companyClients(): CompanyClient[] {
  const raw = process.env.TYMO_API_CLIENTS;
  if (cached && cached.raw === raw) return cached.clients;
  let clients = parseCompanyClients(raw);
  if (clients.length === 0 && process.env.NODE_ENV !== "production" && !raw) clients = devClients();
  cached = { raw, clients };
  return clients;
}

/**
 * Verify a presented key. Returns the matching clients (one per app; the
 * development key matches both) or an empty list. Constant-time compare.
 */
export function authenticateCompanyKey(key: string | null | undefined): CompanyClient[] {
  if (!key) return [];
  const m = KEY_RE.exec(key);
  if (!m) return [];
  const id = m[1];
  const presented = Buffer.from(sha256Hex(key), "hex");
  return companyClients().filter((c) => {
    if (c.id !== id) return false;
    const expected = Buffer.from(c.keySha256, "hex");
    return expected.length === presented.length && timingSafeEqual(expected, presented);
  });
}

export function clientCoversTenant(client: Pick<CompanyClient, "tenants">, slug: string): boolean {
  return client.tenants.includes(slug) || client.tenants.includes("*");
}

/**
 * Where a tenant's company apps live. The first configured client for that
 * tenant and app wins; otherwise COMPANY_WEB_URL / COMPANY_SERVICES_URL.
 */
export function companyUrls(slug: string | null | undefined): { web: string; staff: string } {
  const clients = companyClients();
  const find = (app: CompanyApp) =>
    slug ? clients.find((c) => c.app === app && c.tenants.includes(slug))?.url : undefined;
  return { web: find("web") ?? env.companyWebUrl, staff: find("staff") ?? env.companyServicesUrl };
}
