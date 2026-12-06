/**
 * The demo meeting provider (see docs/plans/demo-meeting-contracts.md,
 * section 3): Google Calendar through its REST API, or the in-memory fake.
 *
 * Google auth is a service account with domain-wide delegation acting as the
 * host. The RS256 JWT is signed with node:crypto and exchanged for an access
 * token; no googleapis dependency. Every request goes through the injected
 * fetch with a 10 second timeout.
 */

import { createSign } from "node:crypto";
import { createFakeMeetingProvider } from "./meeting-fake.mjs";

export const googleTokenUrl = "https://oauth2.googleapis.com/token";
export const googleCalendarBase = "https://www.googleapis.com/calendar/v3";
export const googleScopes =
  "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy";

const timeoutMs = 10_000;
const tokenLifetimeSeconds = 3600;
const tokenRefreshMarginMs = 60_000;
const pendingRetryDelayMs = 1500;

/**
 * Thrown by every provider method. code is "unavailable" (network, timeout,
 * 5xx, auth, rate limit) or "rejected" (any other 4xx). status is the HTTP
 * status when there was one. Messages carry no secrets or personal data.
 */
export class MeetingProviderError extends Error {
  /**
   * @param {"unavailable" | "rejected"} code
   * @param {string} message
   * @param {{ status?: number, cause?: unknown }} [options]
   */
  constructor(code, message, { status, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "MeetingProviderError";
    this.code = code;
    this.status = status ?? null;
  }
}

const base64url = (value) => Buffer.from(value).toString("base64url");

/**
 * An RS256-signed JWT for the claims.
 *
 * @param {Record<string, unknown>} claims
 * @param {string} privateKey PEM
 */
export function signJwt(claims, privateKey) {
  const input = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify(claims))}`;
  const signature = createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url");
  return `${input}.${signature}`;
}

/** The Google event id for a request uuid: its dashes removed (base32hex-safe, so retries are idempotent). */
export function googleEventId(requestId) {
  const id = String(requestId ?? "").replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-v]{5,1024}$/.test(id)) {
    throw new MeetingProviderError("rejected", "The event id must be a uuid.");
  }
  return id;
}

/** hangoutLink, else the video entry point's uri, else null. */
export function meetUrlOf(event) {
  if (event?.hangoutLink) return event.hangoutLink;
  const video = event?.conferenceData?.entryPoints?.find?.((entry) => entry?.type === "video");
  return video?.uri ?? null;
}

const conferencePending = (event) => event?.conferenceData?.createRequest?.status?.statusCode === "pending";

/** "unavailable" for auth, rate limit and server trouble; "rejected" for the rest of 4xx. */
function codeForStatus(status) {
  return status === 401 || status === 403 || status === 429 || status >= 500 ? "unavailable" : "rejected";
}

/** Google's short machine reason ("notFound", "invalid"...), never its free-text message. */
async function googleReason(response) {
  try {
    const body = await response.json();
    const reason = body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? body?.error;
    return typeof reason === "string" && /^[\w.-]{1,60}$/.test(reason) ? reason : null;
  } catch {
    return null;
  }
}

function isoInstant(value, label) {
  const ms = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new MeetingProviderError("rejected", `${label} is not a valid time.`);
  return new Date(ms).toISOString();
}

/**
 * The Google Calendar provider for config.google.
 *
 * @param {{ timeZone: string, google: { clientEmail: string, privateKey: string, hostEmail: string, calendarId: string } }} config
 * @param {{ fetch?: typeof fetch, now?: () => Date, delay?: (ms: number) => Promise<void> }} [options]
 */
export function createGoogleMeetingProvider(
  config,
  { fetch: fetchImpl = globalThis.fetch, now = () => new Date(), delay = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  const { clientEmail, privateKey, hostEmail, calendarId } = config.google;
  const eventsUrl = `${googleCalendarBase}/calendars/${encodeURIComponent(calendarId)}/events`;
  const eventUrl = (eventId) => `${eventsUrl}/${encodeURIComponent(eventId)}`;
  let cached = null; // { token, expiresAt }
  let inFlight = null;

  async function send(url, init, what) {
    try {
      return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new MeetingProviderError("unavailable", `Google ${what} did not answer.`, { cause: error });
    }
  }

  async function fetchToken() {
    const issuedAt = Math.floor(now().getTime() / 1000);
    const assertion = signJwt(
      { iss: clientEmail, sub: hostEmail, scope: googleScopes, aud: googleTokenUrl, iat: issuedAt, exp: issuedAt + tokenLifetimeSeconds },
      privateKey,
    );
    const response = await send(
      googleTokenUrl,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      },
      "sign-in",
    );
    if (!response.ok) {
      const reason = await googleReason(response);
      // Any token failure is a setup or Google problem, never the visitor's: unavailable.
      throw new MeetingProviderError(
        "unavailable",
        `Google sign-in failed with ${response.status}${reason ? ` (${reason})` : ""}.`,
        { status: response.status },
      );
    }
    let body;
    try {
      body = await response.json();
    } catch (error) {
      throw new MeetingProviderError("unavailable", "Google sign-in returned an unreadable answer.", { cause: error });
    }
    if (typeof body?.access_token !== "string" || !body.access_token) {
      throw new MeetingProviderError("unavailable", "Google sign-in returned no access token.");
    }
    const lifetime = Number.isFinite(body.expires_in) ? body.expires_in : tokenLifetimeSeconds;
    cached = { token: body.access_token, expiresAt: now().getTime() + lifetime * 1000 };
    return cached.token;
  }

  /** A cached access token until 60 seconds before it expires; concurrent callers share one exchange. */
  async function accessToken() {
    if (cached && now().getTime() < cached.expiresAt - tokenRefreshMarginMs) return cached.token;
    inFlight ??= fetchToken().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  /**
   * One authorized Calendar API call. Returns the parsed JSON body (or null
   * for an empty one) on success, or `{ status }` for a status in `allow`.
   */
  async function call(method, url, body, what, allow = []) {
    const token = await accessToken();
    const response = await send(
      url,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      what,
    );
    if (allow.includes(response.status)) return { status: response.status };
    if (!response.ok) {
      if (response.status === 401) cached = null;
      const reason = await googleReason(response);
      throw new MeetingProviderError(
        codeForStatus(response.status),
        `Google ${what} failed with ${response.status}${reason ? ` (${reason})` : ""}.`,
        { status: response.status },
      );
    }
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new MeetingProviderError("unavailable", `Google ${what} returned an unreadable answer.`, { cause: error });
    }
  }

  return {
    /** Busy intervals on the host calendar between timeMin and timeMax, as ISO UTC. */
    async freeBusy({ timeMin, timeMax }) {
      const body = {
        timeMin: isoInstant(timeMin, "timeMin"),
        timeMax: isoInstant(timeMax, "timeMax"),
        timeZone: "UTC",
        items: [{ id: calendarId }],
      };
      const result = await call("POST", `${googleCalendarBase}/freeBusy`, body, "free/busy");
      const calendars = result?.calendars ?? {};
      const entries = Object.values(calendars);
      const calendar = calendars[calendarId] ?? (entries.length === 1 ? entries[0] : null);
      if (!calendar || calendar.errors?.length) {
        const reason = calendar?.errors?.[0]?.reason;
        throw new MeetingProviderError(
          "unavailable",
          `Google free/busy had no answer for the host calendar${typeof reason === "string" ? ` (${reason})` : ""}.`,
        );
      }
      return (calendar.busy ?? []).map(({ start, end }) => ({
        start: isoInstant(start, "busy start"),
        end: isoInstant(end, "busy end"),
      }));
    },

    /**
     * Inserts the event with a Meet link and invites the attendee. Idempotent
     * on `id`: a 409 means it already exists, so the existing event is read.
     */
    async createEvent({ id, startsAt, endsAt, timeZone, summary, description, attendee }) {
      const eventId = googleEventId(id);
      const zone = timeZone || config.timeZone;
      const body = {
        id: eventId,
        summary,
        description,
        start: { dateTime: isoInstant(startsAt, "startsAt"), timeZone: zone },
        end: { dateTime: isoInstant(endsAt, "endsAt"), timeZone: zone },
        attendees: [{ email: attendee.email, ...(attendee.name ? { displayName: attendee.name } : {}) }],
        conferenceData: { createRequest: { requestId: eventId, conferenceSolutionKey: { type: "hangoutsMeet" } } },
      };
      const inserted = await call(
        "POST",
        `${eventsUrl}?conferenceDataVersion=1&sendUpdates=all`,
        body,
        "event insert",
        [409],
      );
      let event = inserted?.status === 409 ? await call("GET", eventUrl(eventId), undefined, "event read") : inserted;
      if (!meetUrlOf(event) && conferencePending(event)) {
        await delay(pendingRetryDelayMs);
        event = await call("GET", eventUrl(eventId), undefined, "event read");
      }
      return { eventId: event?.id ?? eventId, meetUrl: meetUrlOf(event) };
    },

    /** Moves the event and emails the update to guests. */
    async moveEvent({ eventId, startsAt, endsAt, timeZone }) {
      const zone = timeZone || config.timeZone;
      const event = await call(
        "PATCH",
        `${eventUrl(eventId)}?sendUpdates=all`,
        {
          start: { dateTime: isoInstant(startsAt, "startsAt"), timeZone: zone },
          end: { dateTime: isoInstant(endsAt, "endsAt"), timeZone: zone },
        },
        "event move",
      );
      return { meetUrl: meetUrlOf(event) };
    },

    /** Deletes the event and emails the cancellation. Already gone (404, 410) counts as done. */
    async cancelEvent({ eventId }) {
      await call("DELETE", `${eventUrl(eventId)}?sendUpdates=all`, undefined, "event cancel", [404, 410]);
    },
  };
}

/**
 * The provider for config.provider: Google Calendar or the in-memory fake.
 *
 * @param {{ provider: "google" | "fake" } & Record<string, any>} config from meetingConfigFromEnv
 * @param {{ fetch?: typeof fetch, now?: () => Date, delay?: (ms: number) => Promise<void> }} [options]
 * @returns {{
 *   freeBusy(range: { timeMin: string, timeMax: string }): Promise<{ start: string, end: string }[]>,
 *   createEvent(event: { id: string, startsAt: string, endsAt: string, timeZone?: string, summary: string,
 *     description: string, attendee: { email: string, name?: string } }): Promise<{ eventId: string, meetUrl: string | null }>,
 *   moveEvent(move: { eventId: string, startsAt: string, endsAt: string, timeZone?: string }): Promise<{ meetUrl: string | null }>,
 *   cancelEvent(cancel: { eventId: string }): Promise<void>,
 * }}
 */
export function createMeetingProvider(config, options = {}) {
  if (config?.provider === "google") return createGoogleMeetingProvider(config, options);
  if (config?.provider === "fake") return createFakeMeetingProvider(config, options);
  throw new TypeError("config.provider must be google or fake.");
}
