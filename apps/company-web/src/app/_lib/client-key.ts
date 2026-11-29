import "server-only";
import { headers } from "next/headers";

/**
 * Who is calling, for rate limiting only (never for identity or trust).
 *
 * Railway's edge proxy puts the caller's address first in X-Forwarded-For;
 * X-Real-IP is the fallback for other proxies and local runs. Values are
 * trimmed, checked to look like an IPv4/IPv6 address, lower-cased and
 * capped, so a forged header can't create an unbounded number of keys or
 * inject separators into "<scope>:ip:<value>" keys.
 */

const MAX_LENGTH = 64;
// IPv4, IPv6 (including ::ffff:1.2.3.4 and zone-less forms). Anything else is ignored.
const ADDRESS = /^[0-9a-f.:]+$/;

type HeaderReader = { get(name: string): string | null };

function cleanAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim().toLowerCase();
  // "[2001:db8::1]:443" -> "2001:db8::1"; "203.0.113.9:443" -> "203.0.113.9"
  const bracketed = value.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) value = bracketed[1]!;
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) value = value.slice(0, value.lastIndexOf(":"));
  if (!value || value.length > MAX_LENGTH || !ADDRESS.test(value)) return null;
  if (!value.includes(".") && !value.includes(":")) return null;
  return value;
}

/** "ip:203.0.113.9", or "ip:unknown" when no usable address header is present. */
export function clientKeyFrom(h: HeaderReader): string {
  const forwarded = h.get("x-forwarded-for")?.split(",")[0];
  const address = cleanAddress(forwarded) ?? cleanAddress(h.get("x-real-ip"));
  return `ip:${address ?? "unknown"}`;
}

/** The current request's client key (server actions and server components). */
export async function getClientKey(): Promise<string> {
  return clientKeyFrom(await headers());
}
