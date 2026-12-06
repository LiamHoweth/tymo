/**
 * Turns working hours, booking rules and busy intervals into open demo slots
 * (see docs/plans/demo-meeting-contracts.md, section 2). Pure functions.
 *
 * Instants are ISO UTC strings ("2026-12-07T15:00:00.000Z"). Days are
 * YYYY-MM-DD dates in config.timeZone. Wall-clock times are built with Luxon
 * in the host zone and slots step in real minutes, so DST changes are safe.
 */

import { DateTime } from "luxon";

export const maxSlotDays = 42;

const minuteMs = 60_000;

/** Date | epoch ms | ISO string -> epoch ms. Throws RangeError when it is not a time. */
function toMs(value, label) {
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError(`${label} is not a valid time.`);
  return ms;
}

const iso = (ms) => new Date(ms).toISOString();

/** "2026-12-07" in `zone` at midnight, or a RangeError. */
function parseDate(date, zone, label) {
  const day = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? DateTime.fromISO(date, { zone }) : null;
  if (!day || !day.isValid) throw new RangeError(`${label} must be a YYYY-MM-DD date.`);
  return day.startOf("day");
}

/** The wall-clock time "HH:MM" (or "24:00") on `day` in the host zone. */
function atClock(day, clock) {
  const [hour, minute] = clock.split(":").map(Number);
  if (hour === 24) return day.plus({ days: 1 }).startOf("day");
  return DateTime.fromObject({ year: day.year, month: day.month, day: day.day, hour, minute }, { zone: day.zone });
}

/**
 * The bookable date range: today in the host zone through today + windowDays - 1.
 *
 * @param {{ timeZone: string, windowDays: number }} config
 * @param {Date | number | string} now
 * @returns {{ firstDate: string, lastDate: string }}
 */
export function slotWindow(config, now) {
  const today = DateTime.fromMillis(toMs(now, "now"), { zone: config.timeZone }).startOf("day");
  return { firstDate: today.toISODate(), lastDate: today.plus({ days: config.windowDays - 1 }).toISODate() };
}

/**
 * The host-zone date ("2026-12-07") an instant falls on. Useful for keying bookedPerDay.
 *
 * @param {{ timeZone: string }} config
 * @param {Date | number | string} instant
 */
export function hostDate(config, instant) {
  return DateTime.fromMillis(toMs(instant, "instant"), { zone: config.timeZone }).toISODate();
}

/**
 * Open slots for `days` days starting at `from`, clipped to the booking window.
 * Every day in the clipped range is listed, even with no open slots.
 *
 * A slot starts at a working-hours range start plus a multiple of
 * config.minutes and ends by the range end. It is open when it starts at or
 * after now + noticeHours, [start - buffer, end + buffer) overlaps no busy
 * interval, and bookedPerDay[date] is below maxPerDay.
 *
 * @param {object} input
 * @param {{ timeZone: string, hours: Record<number, [string, string][]>, minutes: number,
 *   bufferMinutes: number, maxPerDay: number, noticeHours: number, windowDays: number }} input.config
 * @param {string} [input.from] YYYY-MM-DD in the host zone; defaults to the window's first date.
 * @param {number} input.days 1 to 42.
 * @param {Date | number | string} input.now
 * @param {{ start: string, end: string }[]} [input.busy]
 * @param {Record<string, number>} [input.bookedPerDay]
 * @returns {{ timeZone: string, minutes: number, firstDate: string, lastDate: string,
 *   days: { date: string, slots: string[] }[] }}
 * @throws {RangeError} when from, days, now or a busy interval is invalid.
 */
export function generateSlots({ config, from, days, now, busy = [], bookedPerDay = {} }) {
  const zone = config.timeZone;
  if (!Number.isInteger(days) || days < 1 || days > maxSlotDays) {
    throw new RangeError(`days must be a whole number from 1 to ${maxSlotDays}.`);
  }
  const nowMs = toMs(now, "now");
  const window = slotWindow(config, nowMs);
  const first = parseDate(window.firstDate, zone, "firstDate");
  const last = parseDate(window.lastDate, zone, "lastDate");
  const requested = from == null ? first : parseDate(from, zone, "from");
  const start = requested < first ? first : requested;
  const requestedEnd = requested.plus({ days: days - 1 });
  const end = requestedEnd > last ? last : requestedEnd;

  if (!Array.isArray(busy)) throw new RangeError("busy must be a list of { start, end } intervals.");
  const busyMs = busy.map((interval, i) => {
    const s = toMs(interval?.start, `busy[${i}].start`);
    const e = toMs(interval?.end, `busy[${i}].end`);
    if (e < s) throw new RangeError(`busy[${i}] ends before it starts.`);
    return [s, e];
  });

  const slotMs = config.minutes * minuteMs;
  const bufferMs = config.bufferMinutes * minuteMs;
  const earliest = nowMs + config.noticeHours * 60 * minuteMs;
  const clear = (s, e) => busyMs.every(([bs, be]) => !(s - bufferMs < be && bs < e + bufferMs));

  const result = [];
  // Step by calendar date: where DST starts at midnight, a day can begin at 01:00.
  for (let day = start; day.toISODate() <= end.toISODate(); day = day.plus({ days: 1 }).startOf("day")) {
    const date = day.toISODate();
    const slots = [];
    if ((bookedPerDay?.[date] ?? 0) < config.maxPerDay) {
      for (const [open, close] of config.hours[day.weekday] ?? []) {
        const rangeEnd = atClock(day, close).toMillis();
        for (let s = atClock(day, open).toMillis(); s + slotMs <= rangeEnd; s += slotMs) {
          if (s >= earliest && clear(s, s + slotMs)) slots.push(iso(s));
        }
      }
    }
    result.push({ date, slots });
  }

  return { timeZone: zone, minutes: config.minutes, firstDate: window.firstDate, lastDate: window.lastDate, days: result };
}

/**
 * Whether `instant` is one of the open slots in a generateSlots result.
 * Any ISO spelling of the same instant with an explicit offset matches
 * ("...Z" or "...-06:00"); anything else is false.
 *
 * @param {{ days: { slots: string[] }[] }} result
 * @param {string} instant
 */
export function isOpenSlot(result, instant) {
  const explicit = typeof instant === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/i.test(instant);
  const ms = explicit ? Date.parse(instant) : NaN;
  if (!Number.isFinite(ms)) return false;
  const wanted = iso(ms);
  return result.days.some((day) => day.slots.includes(wanted));
}

/**
 * The ISO end of the slot that starts at `instant`.
 *
 * @param {{ minutes: number }} config
 * @param {string} instant
 * @throws {RangeError} when instant is not a time.
 */
export function slotEnd(config, instant) {
  return iso(toMs(instant, "slot start") + config.minutes * minuteMs);
}
