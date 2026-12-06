/**
 * The in-memory demo meeting provider for local dev and tests. Same interface
 * as the Google provider (see meeting-google.mjs), no network, deterministic:
 * a small fixed weekly pattern of busy times so the calendar looks lived in,
 * plus every event created through it.
 */

import { DateTime } from "luxon";
import { MeetingProviderError } from "./meeting-google.mjs";

export const fakeMeetUrl = "https://meet.google.com/fak-emee-tng";

/** Busy wall-clock ranges in the host zone, by Luxon weekday (1 = Monday). Weekends are free. */
export const fakeBusyPattern = {
  1: [["10:00", "11:00"]],
  2: [["13:00", "14:30"]],
  3: [["09:00", "09:30"], ["15:30", "16:30"]],
  4: [["11:30", "12:30"]],
  5: [["14:00", "17:00"]],
  6: [],
  7: [],
};

const maxPatternDays = 400;

function instantMs(value, label) {
  const ms = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new MeetingProviderError("rejected", `${label} is not a valid time.`);
  return ms;
}

const iso = (ms) => new Date(ms).toISOString();

function atClock(day, clock) {
  const [hour, minute] = clock.split(":").map(Number);
  return DateTime.fromObject({ year: day.year, month: day.month, day: day.day, hour, minute }, { zone: day.zone }).toMillis();
}

/**
 * The fake provider. createMeetingProvider also passes its { fetch, now } options; the fake needs neither.
 *
 * @param {{ timeZone: string }} config
 */
export function createFakeMeetingProvider(config) {
  const zone = config.timeZone;
  /** eventId -> { startMs, endMs, attendee, summary, description } */
  const events = new Map();

  return {
    async freeBusy({ timeMin, timeMax }) {
      const minMs = instantMs(timeMin, "timeMin");
      const maxMs = instantMs(timeMax, "timeMax");
      if (maxMs <= minMs) throw new MeetingProviderError("rejected", "timeMax must be after timeMin.", { status: 400 });
      const busy = [];
      let day = DateTime.fromMillis(minMs, { zone }).startOf("day");
      for (let i = 0; i < maxPatternDays && day.toMillis() < maxMs; i += 1, day = day.plus({ days: 1 })) {
        for (const [start, end] of fakeBusyPattern[day.weekday]) busy.push([atClock(day, start), atClock(day, end)]);
      }
      for (const event of events.values()) busy.push([event.startMs, event.endMs]);
      return busy
        .filter(([start, end]) => start < maxMs && end > minMs)
        .sort((a, b) => a[0] - b[0] || a[1] - b[1])
        .map(([start, end]) => ({ start: iso(start), end: iso(end) }));
    },

    async createEvent({ id, startsAt, endsAt, summary, description, attendee }) {
      const eventId = String(id ?? "").replace(/-/g, "").toLowerCase();
      if (!/^[0-9a-v]{5,1024}$/.test(eventId)) {
        throw new MeetingProviderError("rejected", "The event id must be a uuid.", { status: 400 });
      }
      if (!events.has(eventId)) {
        const startMs = instantMs(startsAt, "startsAt");
        const endMs = instantMs(endsAt, "endsAt");
        if (endMs <= startMs) throw new MeetingProviderError("rejected", "The event must end after it starts.", { status: 400 });
        events.set(eventId, { startMs, endMs, attendee: { ...attendee }, summary, description });
      }
      return { eventId, meetUrl: fakeMeetUrl };
    },

    async moveEvent({ eventId, startsAt, endsAt }) {
      const event = events.get(eventId);
      if (!event) throw new MeetingProviderError("rejected", "No such event.", { status: 404 });
      const startMs = instantMs(startsAt, "startsAt");
      const endMs = instantMs(endsAt, "endsAt");
      if (endMs <= startMs) throw new MeetingProviderError("rejected", "The event must end after it starts.", { status: 400 });
      Object.assign(event, { startMs, endMs });
      return { meetUrl: fakeMeetUrl };
    },

    async cancelEvent({ eventId }) {
      events.delete(eventId);
    },
  };
}
