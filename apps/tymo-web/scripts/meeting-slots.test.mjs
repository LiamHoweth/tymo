import assert from "node:assert/strict";
import { test } from "node:test";
import { DateTime } from "luxon";
import { generateSlots, hostDate, isOpenSlot, maxSlotDays, slotEnd, slotWindow } from "./meeting-slots.mjs";

const weekdays = [["09:00", "17:00"]];
const config = {
  provider: "fake",
  timeZone: "America/Chicago",
  hours: { 1: weekdays, 2: weekdays, 3: weekdays, 4: weekdays, 5: weekdays, 6: [], 7: [] },
  minutes: 30,
  bufferMinutes: 15,
  maxPerDay: 6,
  noticeHours: 12,
  windowDays: 30,
  hostName: null,
  google: null,
};

/** Friday Dec 4 2026, 6:00 AM Central. */
const friday = new Date("2026-12-04T12:00:00Z");

/** The slots of one day, from a one-day generateSlots run. */
function day(date, overrides = {}) {
  const result = generateSlots({ config, from: date, days: 1, now: friday, ...overrides });
  assert.equal(result.days.length, 1);
  assert.equal(result.days[0].date, date);
  return result.days[0].slots;
}

/** "2026-12-07T15:00:00.000Z" for 30-minute steps from `first` (UTC). */
function series(first, count, stepMinutes = 30) {
  const start = Date.parse(first);
  return Array.from({ length: count }, (_, i) => new Date(start + i * stepMinutes * 60_000).toISOString());
}

/** Wall-clock "HH:MM" times in Chicago, for readable assertions. */
const central = (slots) => slots.map((iso) => DateTime.fromISO(iso, { zone: "America/Chicago" }).toFormat("HH:mm"));

test("a working day is every 30 minutes from 9:00 to 16:30 Central, in ISO UTC", () => {
  const slots = day("2026-12-07");
  assert.equal(slots.length, 16);
  assert.deepEqual(slots, series("2026-12-07T15:00:00.000Z", 16));
  assert.equal(slots[0], "2026-12-07T15:00:00.000Z");
  assert.equal(slots.at(-1), "2026-12-07T22:30:00.000Z");
});

test("returns the result shape with the window, zone and length", () => {
  const result = generateSlots({ config, from: "2026-12-07", days: 2, now: friday });
  assert.deepEqual(Object.keys(result), ["timeZone", "minutes", "firstDate", "lastDate", "days"]);
  assert.equal(result.timeZone, "America/Chicago");
  assert.equal(result.minutes, 30);
  assert.equal(result.firstDate, "2026-12-04");
  assert.equal(result.lastDate, "2027-01-02");
  assert.deepEqual(result.days.map((d) => d.date), ["2026-12-07", "2026-12-08"]);
});

test("buffer: a busy 10:00-10:30 blocks 9:30, 10:00 and 10:30 but not 9:00 or 11:00", () => {
  const busy = [{ start: "2026-12-07T16:00:00Z", end: "2026-12-07T16:30:00Z" }];
  const open = central(day("2026-12-07", { busy }));
  assert.ok(open.includes("09:00"));
  assert.ok(!open.includes("09:30"), "[9:15, 10:15) overlaps the busy 10:00");
  assert.ok(!open.includes("10:00"));
  assert.ok(!open.includes("10:30"), "[10:15, 11:15) overlaps the busy until 10:30");
  assert.ok(open.includes("11:00"));
  assert.equal(open.length, 13);
});

test("buffer: intervals are half-open, so touching is not overlapping", () => {
  // Busy 8:00-8:45 ends exactly where 9:00's buffered start [8:45, ...) begins.
  assert.equal(central(day("2026-12-07", { busy: [{ start: "2026-12-07T14:00:00Z", end: "2026-12-07T14:45:00Z" }] }))[0], "09:00");
  // One more minute and 9:00 is blocked.
  assert.equal(central(day("2026-12-07", { busy: [{ start: "2026-12-07T14:00:00Z", end: "2026-12-07T14:46:00Z" }] }))[0], "09:30");
  // Busy from 17:15 starts exactly where 16:30's buffered end (17:15) stops.
  assert.equal(central(day("2026-12-07", { busy: [{ start: "2026-12-07T23:15:00Z", end: "2026-12-08T00:00:00Z" }] })).at(-1), "16:30");
  assert.equal(central(day("2026-12-07", { busy: [{ start: "2026-12-07T23:14:00Z", end: "2026-12-08T00:00:00Z" }] })).at(-1), "16:00");
});

test("buffer: zero buffer lets back-to-back slots sit next to a meeting", () => {
  const busy = [{ start: "2026-12-07T16:00:00Z", end: "2026-12-07T16:30:00Z" }];
  const open = central(day("2026-12-07", { busy, config: { ...config, bufferMinutes: 0 } }));
  assert.ok(open.includes("09:30"));
  assert.ok(!open.includes("10:00"));
  assert.ok(open.includes("10:30"));
  assert.equal(open.length, 15);
});

test("busy: a zero-length or all-day busy interval and offsets other than Z", () => {
  // A zero-length busy at 12:00 still blocks the slots whose buffered range contains it.
  const point = central(day("2026-12-07", { busy: [{ start: "2026-12-07T12:00:00-06:00", end: "2026-12-07T12:00:00-06:00" }] }));
  assert.ok(!point.includes("11:30") && !point.includes("12:00"));
  assert.ok(point.includes("11:00") && point.includes("12:30"));
  assert.deepEqual(day("2026-12-07", { busy: [{ start: "2026-12-07T06:00:00Z", end: "2026-12-08T06:00:00Z" }] }), []);
});

test("notice: slots start at or after now + noticeHours", () => {
  // Monday 8:00 AM Central with 2 hours' notice: 10:00 is the first open slot.
  const monday8 = new Date("2026-12-07T14:00:00Z");
  const withNotice = { ...config, noticeHours: 2 };
  assert.equal(central(day("2026-12-07", { now: monday8, config: withNotice }))[0], "10:00");
  // One millisecond later and 10:00 is too soon.
  assert.equal(central(day("2026-12-07", { now: new Date(monday8.getTime() + 1), config: withNotice }))[0], "10:30");
  // No notice at 9:10: the 9:00 slot has started, 9:30 is open.
  assert.equal(central(day("2026-12-07", { now: new Date("2026-12-07T15:10:00Z"), config: { ...config, noticeHours: 0 } }))[0], "09:30");
  // The default 12 hours from Sunday 10 PM Central: Monday from 10:00.
  assert.equal(central(day("2026-12-07", { now: new Date("2026-12-07T04:00:00Z") }))[0], "10:00");
  // Notice longer than the day: nothing on Monday, everything on Tuesday.
  const long = { ...config, noticeHours: 48 };
  assert.deepEqual(day("2026-12-07", { now: new Date("2026-12-06T12:00:00Z"), config: long }), []);
  assert.equal(day("2026-12-09", { now: new Date("2026-12-06T12:00:00Z"), config: long }).length, 16);
});

test("maxPerDay: a day at its cap has no slots; others are untouched", () => {
  const result = generateSlots({
    config,
    from: "2026-12-07",
    days: 3,
    now: friday,
    bookedPerDay: { "2026-12-07": 6, "2026-12-08": 5, "2026-12-09": 0 },
  });
  assert.deepEqual(result.days.map((d) => d.slots.length), [0, 16, 16]);
  assert.deepEqual(day("2026-12-07", { bookedPerDay: { "2026-12-07": 9 } }), []);
  assert.deepEqual(day("2026-12-07", { config: { ...config, maxPerDay: 1 }, bookedPerDay: { "2026-12-07": 1 } }), []);
});

test("weekends are closed and empty days are still returned", () => {
  const result = generateSlots({ config, from: "2026-12-04", days: 4, now: friday });
  assert.deepEqual(
    result.days.map((d) => [d.date, d.slots.length]),
    // Friday: 12 hours' notice from 6 AM leaves nothing before 5 PM.
    [["2026-12-04", 0], ["2026-12-05", 0], ["2026-12-06", 0], ["2026-12-07", 16]],
  );
});

test("multiple ranges per day, and ranges that do not divide evenly", () => {
  const split = { ...config, hours: { ...config.hours, 1: [["09:00", "10:00"], ["13:00", "14:00"]] } };
  assert.deepEqual(day("2026-12-07", { config: split }), [
    "2026-12-07T15:00:00.000Z",
    "2026-12-07T15:30:00.000Z",
    "2026-12-07T19:00:00.000Z",
    "2026-12-07T19:30:00.000Z",
  ]);
  // A slot must end by the range end: 10:00-10:30 does not fit in 09:00-10:15.
  const ragged = { ...config, hours: { ...config.hours, 1: [["09:00", "10:15"]] } };
  assert.deepEqual(central(day("2026-12-07", { config: ragged })), ["09:00", "09:30"]);
  // Slots step from each range's own start.
  const offset = { ...config, hours: { ...config.hours, 1: [["09:15", "10:15"], ["10:20", "11:00"]] } };
  assert.deepEqual(central(day("2026-12-07", { config: offset })), ["09:15", "09:45", "10:20"]);
  // 45-minute meetings.
  const long = { ...config, minutes: 45, bufferMinutes: 0 };
  assert.deepEqual(central(day("2026-12-07", { config: long })), [
    "09:00", "09:45", "10:30", "11:15", "12:00", "12:45", "13:30", "14:15", "15:00", "15:45",
  ]);
  // Buffers between ranges apply to busy time only, not to range edges.
  const touching = { ...config, hours: { ...config.hours, 1: [["09:00", "10:00"], ["10:00", "11:00"]] } };
  assert.deepEqual(central(day("2026-12-07", { config: touching })), ["09:00", "09:30", "10:00", "10:30"]);
});

test("window: slotWindow is today in the host zone through windowDays - 1", () => {
  assert.deepEqual(slotWindow(config, friday), { firstDate: "2026-12-04", lastDate: "2027-01-02" });
  // 9 PM Thursday Central is already Friday in UTC: the host zone decides.
  assert.deepEqual(slotWindow(config, new Date("2026-12-04T03:00:00Z")), { firstDate: "2026-12-03", lastDate: "2027-01-01" });
  assert.deepEqual(slotWindow({ ...config, windowDays: 1 }, friday), { firstDate: "2026-12-04", lastDate: "2026-12-04" });
  // Across the spring-forward night.
  assert.deepEqual(slotWindow({ ...config, windowDays: 2 }, new Date("2026-03-08T05:30:00Z")), {
    firstDate: "2026-03-07",
    lastDate: "2026-03-08",
  });
  assert.deepEqual(slotWindow(config, "2026-12-04T12:00:00Z"), slotWindow(config, friday.getTime()));
});

test("window: requested days are clipped to the booking window", () => {
  const before = generateSlots({ config, from: "2026-12-01", days: 7, now: friday });
  assert.deepEqual(before.days.map((d) => d.date), ["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"]);
  const after = generateSlots({ config, from: "2026-12-30", days: 42, now: friday });
  assert.deepEqual(after.days.map((d) => d.date), ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  assert.deepEqual(generateSlots({ config, from: "2027-02-01", days: 7, now: friday }).days, []);
  assert.deepEqual(generateSlots({ config, from: "2026-11-01", days: 3, now: friday }).days, []);
  const whole = generateSlots({ config, from: "2026-12-04", days: maxSlotDays, now: friday });
  assert.equal(whole.days.length, 30);
  assert.equal(whole.days.at(-1).date, "2027-01-02");
});

test("from defaults to the first date of the window", () => {
  const result = generateSlots({ config, days: 2, now: friday });
  assert.deepEqual(result.days.map((d) => d.date), ["2026-12-04", "2026-12-05"]);
});

/** Slots for one date with a far-back `now`, no notice and a 90-day window. */
function dstDay(date, hours, now) {
  const wide = { ...config, noticeHours: 0, windowDays: 90, hours: { 1: hours, 2: hours, 3: hours, 4: hours, 5: hours, 6: hours, 7: hours } };
  return generateSlots({ config: wide, from: date, days: 1, now }).days[0].slots;
}

test("DST 2026: spring forward on Sunday Mar 8 moves 9:00 from 15:00Z to 14:00Z", () => {
  const result = generateSlots({ config, from: "2026-03-06", days: 4, now: new Date("2026-03-01T00:00:00Z") });
  assert.deepEqual(result.days.map((d) => d.date), ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09"]);
  assert.deepEqual(result.days[0].slots, series("2026-03-06T15:00:00.000Z", 16));
  assert.deepEqual(result.days[1].slots, []);
  assert.deepEqual(result.days[2].slots, []);
  assert.deepEqual(result.days[3].slots, series("2026-03-09T14:00:00.000Z", 16));
  assert.deepEqual(central(result.days[3].slots).slice(0, 2), ["09:00", "09:30"]);
});

test("DST 2026: fall back on Sunday Nov 1 moves 9:00 from 14:00Z to 15:00Z", () => {
  const result = generateSlots({ config, from: "2026-10-30", days: 4, now: new Date("2026-10-25T00:00:00Z") });
  assert.deepEqual(result.days[0].slots, series("2026-10-30T14:00:00.000Z", 16));
  assert.deepEqual(result.days[3].slots, series("2026-11-02T15:00:00.000Z", 16));
});

test("DST 2027: Mar 14 and Nov 7", () => {
  const spring = generateSlots({ config, from: "2027-03-12", days: 4, now: new Date("2027-03-10T12:00:00Z") });
  assert.equal(spring.days[0].slots[0], "2027-03-12T15:00:00.000Z");
  assert.equal(spring.days[3].date, "2027-03-15");
  assert.equal(spring.days[3].slots[0], "2027-03-15T14:00:00.000Z");
  assert.equal(spring.days[3].slots.at(-1), "2027-03-15T21:30:00.000Z");
  const fall = generateSlots({ config, from: "2027-11-05", days: 4, now: new Date("2027-11-01T12:00:00Z") });
  assert.equal(fall.days[0].slots[0], "2027-11-05T14:00:00.000Z");
  assert.equal(fall.days[3].date, "2027-11-08");
  assert.equal(fall.days[3].slots[0], "2027-11-08T15:00:00.000Z");
});

test("DST: hours across the change step in real minutes (3 real hours in spring, 5 in fall)", () => {
  const night = [["00:00", "04:00"]];
  assert.deepEqual(dstDay("2026-03-08", night, new Date("2026-03-01T00:00:00Z")), series("2026-03-08T06:00:00.000Z", 6));
  assert.deepEqual(dstDay("2026-11-01", night, new Date("2026-10-25T00:00:00Z")), series("2026-11-01T05:00:00.000Z", 10));
  assert.deepEqual(dstDay("2027-03-14", night, new Date("2027-03-01T00:00:00Z")), series("2027-03-14T06:00:00.000Z", 6));
  assert.deepEqual(dstDay("2027-11-07", night, new Date("2027-11-01T00:00:00Z")), series("2027-11-07T05:00:00.000Z", 10));
  // The repeated 1:00-2:00 hour is listed twice, once in CDT and once in CST: no gaps, no duplicates.
  const fall = dstDay("2026-11-01", night, new Date("2026-10-25T00:00:00Z"));
  assert.equal(new Set(fall).size, fall.length);
  assert.deepEqual(central(fall), ["00:00", "00:30", "01:00", "01:30", "01:00", "01:30", "02:00", "02:30", "03:00", "03:30"]);
});

test("DST: a range ending at midnight (24:00) on the change day", () => {
  assert.deepEqual(dstDay("2026-03-08", [["22:00", "24:00"]], new Date("2026-03-01T00:00:00Z")), series("2026-03-09T03:00:00.000Z", 4));
  assert.deepEqual(dstDay("2026-03-07", [["23:00", "24:00"]], new Date("2026-03-01T00:00:00Z")), series("2026-03-08T05:00:00.000Z", 2));
});

test("DST: a buffer measured in real minutes across the change", () => {
  // Busy 1:00-1:30 CST (the second 1:00) on Nov 1 2026 is 07:00Z-07:30Z.
  const hours = [["00:00", "04:00"]];
  const wide = { ...config, noticeHours: 0, windowDays: 90, hours: { 7: hours } };
  const slots = generateSlots({
    config: wide,
    from: "2026-11-01",
    days: 1,
    now: new Date("2026-10-25T00:00:00Z"),
    busy: [{ start: "2026-11-01T07:00:00Z", end: "2026-11-01T07:30:00Z" }],
  }).days[0].slots;
  assert.deepEqual(slots, [
    "2026-11-01T05:00:00.000Z",
    "2026-11-01T05:30:00.000Z",
    "2026-11-01T06:00:00.000Z",
    // 06:30Z, 07:00Z and 07:30Z are blocked by the 15-minute buffer.
    "2026-11-01T08:00:00.000Z",
    "2026-11-01T08:30:00.000Z",
    "2026-11-01T09:00:00.000Z",
    "2026-11-01T09:30:00.000Z",
  ]);
});

test("invariants over the whole window with busy time every day", () => {
  const busy = [];
  for (let i = 0; i < 40; i += 1) {
    const d = DateTime.fromISO("2026-12-04", { zone: "America/Chicago" }).plus({ days: i });
    busy.push({ start: d.set({ hour: 10 + (i % 5) }).toUTC().toISO(), end: d.set({ hour: 10 + (i % 5), minute: 20 + i }).toUTC().toISO() });
  }
  const now = new Date("2026-12-04T17:37:00Z");
  const result = generateSlots({ config, from: "2026-12-04", days: 42, now, busy });
  const earliest = now.getTime() + 12 * 3_600_000;
  for (const { date, slots } of result.days) {
    assert.deepEqual([...slots].sort(), slots, "sorted");
    for (const slot of slots) {
      const start = Date.parse(slot);
      const local = DateTime.fromMillis(start, { zone: "America/Chicago" });
      assert.equal(local.toISODate(), date);
      assert.ok(local.weekday <= 5);
      assert.ok(local.hour >= 9 && local.hour < 17);
      assert.equal(local.minute % 30, 0);
      assert.ok(start >= earliest);
      for (const b of busy) {
        const overlaps = start - 15 * 60_000 < Date.parse(b.end) && Date.parse(b.start) < start + 45 * 60_000;
        assert.ok(!overlaps, `${slot} clears ${b.start}`);
      }
      assert.equal(slotEnd(config, slot), new Date(start + 30 * 60_000).toISOString());
    }
  }
});

test("invalid input throws a RangeError", () => {
  const base = { config, from: "2026-12-07", days: 7, now: friday };
  for (const days of [0, -1, 43, 1.5, "7", undefined, null, NaN]) {
    assert.throws(() => generateSlots({ ...base, days }), RangeError, `days=${days}`);
  }
  assert.equal(generateSlots({ ...base, days: 1 }).days.length, 1);
  assert.equal(generateSlots({ ...base, from: "2026-12-04", days: 42 }).days.length, 30);
  for (const from of ["2026-13-01", "2026-02-30", "2026-12-7", "tomorrow", "2026-12-07T00:00:00Z", 20261207]) {
    assert.throws(() => generateSlots({ ...base, from }), RangeError, `from=${from}`);
  }
  for (const now of ["soon", undefined, NaN, new Date("x")]) {
    assert.throws(() => generateSlots({ ...base, now }), RangeError);
  }
  assert.throws(() => generateSlots({ ...base, busy: [{ start: "nope", end: "2026-12-07T16:00:00Z" }] }), /busy\[0\]\.start/);
  assert.throws(() => generateSlots({ ...base, busy: [{ start: "2026-12-07T16:00:00Z" }] }), /busy\[0\]\.end/);
  assert.throws(() => generateSlots({ ...base, busy: [null] }), RangeError);
  assert.throws(
    () => generateSlots({ ...base, busy: [{ start: "2026-12-07T17:00:00Z", end: "2026-12-07T16:00:00Z" }] }),
    /ends before it starts/,
  );
  assert.throws(() => generateSlots({ ...base, busy: "busy" }), RangeError);
  assert.throws(() => slotEnd(config, "later"), RangeError);
});

test("isOpenSlot matches any explicit-offset spelling of an open slot and nothing else", () => {
  const busy = [{ start: "2026-12-07T16:00:00Z", end: "2026-12-07T16:30:00Z" }];
  const result = generateSlots({ config, from: "2026-12-07", days: 2, now: friday, busy });
  assert.equal(isOpenSlot(result, "2026-12-07T15:00:00.000Z"), true);
  assert.equal(isOpenSlot(result, "2026-12-07T15:00:00Z"), true);
  assert.equal(isOpenSlot(result, "2026-12-07T09:00:00-06:00"), true);
  assert.equal(isOpenSlot(result, "2026-12-08T22:30:00.000Z"), true);
  assert.equal(isOpenSlot(result, "2026-12-07T15:30:00.000Z"), false, "blocked by the buffer");
  assert.equal(isOpenSlot(result, "2026-12-07T15:10:00.000Z"), false, "off the grid");
  assert.equal(isOpenSlot(result, "2026-12-07T23:00:00.000Z"), false, "after hours");
  assert.equal(isOpenSlot(result, "2026-12-09T15:00:00.000Z"), false, "outside the result");
  assert.equal(isOpenSlot(result, "2026-12-07T15:00:00"), false, "no offset");
  assert.equal(isOpenSlot(result, "2026-12-07"), false);
  assert.equal(isOpenSlot(result, "nope"), false);
  assert.equal(isOpenSlot(result, undefined), false);
  assert.equal(isOpenSlot(result, 1796137200000), false);
});

test("slotEnd adds the meeting length; hostDate gives the host-zone date", () => {
  assert.equal(slotEnd(config, "2026-12-07T15:00:00.000Z"), "2026-12-07T15:30:00.000Z");
  assert.equal(slotEnd({ ...config, minutes: 45 }, "2026-12-07T09:00:00-06:00"), "2026-12-07T15:45:00.000Z");
  assert.equal(slotEnd(config, "2026-11-01T06:45:00Z"), "2026-11-01T07:15:00.000Z");
  assert.equal(hostDate(config, "2026-12-08T03:00:00Z"), "2026-12-07");
  assert.equal(hostDate(config, "2026-12-08T06:00:00Z"), "2026-12-08");
  assert.equal(hostDate({ ...config, timeZone: "Asia/Tokyo" }, "2026-12-07T16:00:00Z"), "2026-12-08");
});

test("DST at midnight (America/Santiago, Sep 6 2026): every requested day is returned", () => {
  const santiago = { ...config, timeZone: "America/Santiago", windowDays: 60 };
  const result = generateSlots({ config: santiago, from: "2026-09-05", days: 4, now: new Date("2026-09-01T12:00:00Z") });
  assert.deepEqual(result.days.map((d) => d.date), ["2026-09-05", "2026-09-06", "2026-09-07", "2026-09-08"]);
  assert.ok(result.days[3].slots.length > 0, "the Tuesday after the change has its slots");
});
