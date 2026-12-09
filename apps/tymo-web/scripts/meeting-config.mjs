/**
 * Reads and validates the demo meeting scheduler's TYMO_MEETING_* settings
 * (see docs/plans/demo-meeting-contracts.md, section 1).
 *
 * Error messages name the variable at fault but never echo a secret value:
 * the Google private key and the service account address stay out of logs.
 */

import { createPrivateKey } from "node:crypto";
import { IANAZone } from "luxon";

/** Thrown when a TYMO_MEETING_* or GOOGLE_SA_* value is missing or invalid. */
export class MeetingConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "MeetingConfigError";
  }
}

export const defaultMeetingHours = "mon-fri 09:00-17:00";

const dayNumbers = {
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
  sun: 7, sunday: 7,
};

/** Bounds for the whole-number settings: [variable, key, default, min, max]. */
const numberSettings = [
  ["TYMO_MEETING_MINUTES", "minutes", 15, 15, 120],
  ["TYMO_MEETING_BUFFER", "bufferMinutes", 15, 0, 120],
  ["TYMO_MEETING_MAX_PER_DAY", "maxPerDay", 6, 1, 50],
  ["TYMO_MEETING_NOTICE_HOURS", "noticeHours", 12, 0, 336],
  ["TYMO_MEETING_WINDOW_DAYS", "windowDays", 30, 1, 90],
];

const looksLikeEmail = (value) => /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(value);

/** A trimmed env value, or "" when unset. */
const read = (env, name) => (typeof env[name] === "string" ? env[name].trim() : "");

function parseDays(token) {
  const match = /^([a-z]+)(?:-([a-z]+))?$/i.exec(token);
  const first = match && dayNumbers[match[1].toLowerCase()];
  const last = match && (match[2] ? dayNumbers[match[2].toLowerCase()] : first);
  if (!first || !last) {
    throw new MeetingConfigError(`TYMO_MEETING_HOURS: "${token}" is not a day or day range like mon-fri.`);
  }
  if (last < first) {
    throw new MeetingConfigError(`TYMO_MEETING_HOURS: day range "${token}" runs backwards. Write it Monday first, like mon-fri.`);
  }
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/** "9:00" -> 540 minutes after midnight. 24:00 is allowed only as an end. */
function parseTime(text, token, isEnd) {
  const [hours, minutes] = text.split(":").map(Number);
  const valid = minutes <= 59 && (hours <= 23 || (isEnd && hours === 24 && minutes === 0));
  if (!valid) throw new MeetingConfigError(`TYMO_MEETING_HOURS: "${token}" has a time that does not exist.`);
  return hours * 60 + minutes;
}

const clock = (total) => `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;

function parseRange(token) {
  const match = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(token);
  if (!match) throw new MeetingConfigError(`TYMO_MEETING_HOURS: "${token}" is not a time range like 09:00-17:00.`);
  const start = parseTime(match[1], token, false);
  const end = parseTime(match[2], token, true);
  if (end <= start) throw new MeetingConfigError(`TYMO_MEETING_HOURS: "${token}" must end after it starts.`);
  return [start, end];
}

/**
 * Parses working hours such as "mon-fri 09:00-17:00" or
 * "mon-thu 09:00-12:00 13:00-17:00, fri 09:00-12:00" into Luxon weekdays
 * (1 = Monday ... 7 = Sunday) with sorted "HH:MM" ranges. Days not named are
 * closed (an empty list). Overlapping ranges on one day are an error.
 *
 * @param {string} text
 * @returns {Record<1|2|3|4|5|6|7, [string, string][]>}
 */
export function parseMeetingHours(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new MeetingConfigError("TYMO_MEETING_HOURS is empty. Use a value like mon-fri 09:00-17:00.");
  }
  const minutesByDay = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [], 7: [] };
  for (const group of text.split(",")) {
    const tokens = group.trim().split(/\s+/).filter(Boolean);
    if (tokens.length < 2) {
      throw new MeetingConfigError(
        `TYMO_MEETING_HOURS: "${group.trim()}" needs days then at least one time range, like mon-fri 09:00-17:00.`,
      );
    }
    const days = parseDays(tokens[0]);
    const ranges = tokens.slice(1).map(parseRange);
    for (const day of days) minutesByDay[day].push(...ranges);
  }
  const hours = {};
  for (const day of [1, 2, 3, 4, 5, 6, 7]) {
    const ranges = minutesByDay[day].sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i += 1) {
      if (ranges[i][0] < ranges[i - 1][1]) {
        throw new MeetingConfigError(
          `TYMO_MEETING_HOURS: ${clock(ranges[i - 1][0])}-${clock(ranges[i - 1][1])} and ${clock(ranges[i][0])}-${clock(ranges[i][1])} overlap on the same day.`,
        );
      }
    }
    hours[day] = ranges.map(([start, end]) => [clock(start), clock(end)]);
  }
  return hours;
}

function readNumber(env, name, fallback, min, max) {
  const text = read(env, name);
  if (!text) return fallback;
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new MeetingConfigError(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** A PEM private key pasted as one line with \n escapes (or quoted, as in the JSON key file), back to a real PEM. */
export function normalizePrivateKey(raw) {
  let key = String(raw).trim();
  if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) key = key.slice(1, -1);
  return key.replace(/\\r\\n|\\n/g, "\n").replace(/\r\n/g, "\n").trim() + "\n";
}

function readGoogle(env) {
  const missing = ["GOOGLE_SA_CLIENT_EMAIL", "GOOGLE_SA_PRIVATE_KEY", "TYMO_MEETING_HOST_EMAIL"].filter(
    (name) => !read(env, name),
  );
  if (missing.length) {
    throw new MeetingConfigError(`TYMO_MEETING_PROVIDER=google needs ${missing.join(", ")}.`);
  }
  const clientEmail = read(env, "GOOGLE_SA_CLIENT_EMAIL");
  const hostEmail = read(env, "TYMO_MEETING_HOST_EMAIL");
  if (!looksLikeEmail(clientEmail)) throw new MeetingConfigError("GOOGLE_SA_CLIENT_EMAIL is not an email address.");
  if (!looksLikeEmail(hostEmail)) throw new MeetingConfigError("TYMO_MEETING_HOST_EMAIL is not an email address.");
  const privateKey = normalizePrivateKey(env.GOOGLE_SA_PRIVATE_KEY);
  try {
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== "rsa") throw new Error("not rsa");
  } catch {
    // The parser's own message is dropped on purpose: it must not reach logs next to key material.
    throw new MeetingConfigError("GOOGLE_SA_PRIVATE_KEY is not a readable RSA private key in PEM form.");
  }
  return { clientEmail, privateKey, hostEmail, calendarId: read(env, "TYMO_MEETING_CALENDAR_ID") || "primary" };
}

/**
 * The meeting scheduler's settings, or null when scheduling is off.
 *
 * With TYMO_MEETING_PROVIDER unset the provider is "fake" in local dev and
 * tests (NODE_ENV is not production and RAILWAY_ENVIRONMENT_ID is unset), and
 * null everywhere else. "fake" is refused when NODE_ENV=production.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {null | {
 *   provider: "google" | "fake",
 *   timeZone: string,
 *   hours: Record<1|2|3|4|5|6|7, [string, string][]>,
 *   minutes: number, bufferMinutes: number, maxPerDay: number, noticeHours: number, windowDays: number,
 *   hostName: string | null,
 *   google: { clientEmail: string, privateKey: string, hostEmail: string, calendarId: string } | null,
 * }}
 * @throws {MeetingConfigError}
 */
export function meetingConfigFromEnv(env = process.env) {
  const production = read(env, "NODE_ENV") === "production";
  let provider = read(env, "TYMO_MEETING_PROVIDER").toLowerCase();
  if (!provider) {
    if (production || read(env, "RAILWAY_ENVIRONMENT_ID")) return null;
    provider = "fake";
  }
  if (provider !== "google" && provider !== "fake") {
    throw new MeetingConfigError("TYMO_MEETING_PROVIDER must be google or fake.");
  }
  if (provider === "fake" && production) {
    throw new MeetingConfigError("TYMO_MEETING_PROVIDER=fake is not allowed when NODE_ENV=production.");
  }

  const timeZone = read(env, "TYMO_MEETING_TIME_ZONE") || "America/Chicago";
  if (!IANAZone.isValidZone(timeZone)) {
    throw new MeetingConfigError(`TYMO_MEETING_TIME_ZONE "${timeZone}" is not an IANA time zone like America/Chicago.`);
  }

  const config = {
    provider,
    timeZone,
    hours: parseMeetingHours(read(env, "TYMO_MEETING_HOURS") || defaultMeetingHours),
  };
  for (const [name, key, fallback, min, max] of numberSettings) {
    config[key] = readNumber(env, name, fallback, min, max);
  }
  config.hostName = read(env, "TYMO_MEETING_HOST_NAME") || null;
  config.google = provider === "google" ? readGoogle(env) : null;
  return config;
}
