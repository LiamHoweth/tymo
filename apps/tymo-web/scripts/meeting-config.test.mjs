import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { MeetingConfigError, meetingConfigFromEnv, normalizePrivateKey, parseMeetingHours } from "./meeting-config.mjs";

const { privateKey: pem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
/** The key as Railway or a JSON key file holds it: one line with \n escapes. */
const escapedPem = pem.trim().replace(/\n/g, "\\n");

const googleEnv = {
  TYMO_MEETING_PROVIDER: "google",
  GOOGLE_SA_CLIENT_EMAIL: "scheduler@example-project.iam.example.test",
  GOOGLE_SA_PRIVATE_KEY: escapedPem,
  TYMO_MEETING_HOST_EMAIL: "host@example.test",
};

const weekdays = [["09:00", "17:00"]];

test("defaults to the fake provider in local dev and tests", () => {
  assert.deepEqual(meetingConfigFromEnv({}), {
    provider: "fake",
    timeZone: "America/Chicago",
    hours: { 1: weekdays, 2: weekdays, 3: weekdays, 4: weekdays, 5: weekdays, 6: [], 7: [] },
    minutes: 15,
    bufferMinutes: 15,
    maxPerDay: 6,
    noticeHours: 12,
    windowDays: 30,
    hostName: null,
    google: null,
  });
  assert.equal(meetingConfigFromEnv({ NODE_ENV: "test" }).provider, "fake");
  assert.equal(meetingConfigFromEnv({ TYMO_MEETING_PROVIDER: "  " }).provider, "fake");
});

test("is off (null) when unset in production or on Railway", () => {
  assert.equal(meetingConfigFromEnv({ NODE_ENV: "production" }), null);
  assert.equal(meetingConfigFromEnv({ RAILWAY_ENVIRONMENT_ID: "env-1" }), null);
  // Off wins before any other value is read, so a bad value elsewhere does not crash the site.
  assert.equal(meetingConfigFromEnv({ NODE_ENV: "production", TYMO_MEETING_MINUTES: "x" }), null);
});

test("refuses fake in production but allows it explicitly on a Railway staging service", () => {
  assert.throws(
    () => meetingConfigFromEnv({ TYMO_MEETING_PROVIDER: "fake", NODE_ENV: "production" }),
    (error) => error instanceof MeetingConfigError && /not allowed when NODE_ENV=production/.test(error.message),
  );
  assert.equal(meetingConfigFromEnv({ TYMO_MEETING_PROVIDER: "FAKE", RAILWAY_ENVIRONMENT_ID: "env-1" }).provider, "fake");
});

test("rejects an unknown provider", () => {
  assert.throws(() => meetingConfigFromEnv({ TYMO_MEETING_PROVIDER: "outlook" }), MeetingConfigError);
});

test("reads every setting", () => {
  const config = meetingConfigFromEnv({
    ...googleEnv,
    NODE_ENV: "production",
    TYMO_MEETING_TIME_ZONE: "America/New_York",
    TYMO_MEETING_HOURS: "mon-thu 09:00-12:00 13:00-17:00, fri 09:00-12:00",
    TYMO_MEETING_MINUTES: "45",
    TYMO_MEETING_BUFFER: "0",
    TYMO_MEETING_MAX_PER_DAY: "3",
    TYMO_MEETING_NOTICE_HOURS: "24",
    TYMO_MEETING_WINDOW_DAYS: "14",
    TYMO_MEETING_HOST_NAME: " Example Host ",
    TYMO_MEETING_CALENDAR_ID: "calls@example.test",
  });
  const split = [["09:00", "12:00"], ["13:00", "17:00"]];
  assert.equal(config.provider, "google");
  assert.equal(config.timeZone, "America/New_York");
  assert.deepEqual(config.hours, { 1: split, 2: split, 3: split, 4: split, 5: [["09:00", "12:00"]], 6: [], 7: [] });
  assert.equal(config.minutes, 45);
  assert.equal(config.bufferMinutes, 0);
  assert.equal(config.maxPerDay, 3);
  assert.equal(config.noticeHours, 24);
  assert.equal(config.windowDays, 14);
  assert.equal(config.hostName, "Example Host");
  assert.deepEqual(config.google, {
    clientEmail: "scheduler@example-project.iam.example.test",
    privateKey: pem,
    hostEmail: "host@example.test",
    calendarId: "calls@example.test",
  });
});

test("google: converts escaped newlines in the key and defaults the calendar to primary", () => {
  const config = meetingConfigFromEnv(googleEnv);
  assert.equal(config.google.privateKey, pem);
  assert.ok(config.google.privateKey.includes("\n"));
  assert.ok(!config.google.privateKey.includes("\\n"));
  assert.equal(config.google.calendarId, "primary");
  // A real multi-line paste and a JSON-quoted value both work too.
  assert.equal(meetingConfigFromEnv({ ...googleEnv, GOOGLE_SA_PRIVATE_KEY: pem }).google.privateKey, pem);
  assert.equal(meetingConfigFromEnv({ ...googleEnv, GOOGLE_SA_PRIVATE_KEY: `"${escapedPem}"` }).google.privateKey, pem);
  assert.equal(normalizePrivateKey("a\\r\\nb\\nc"), "a\nb\nc\n");
});

test("google: names every missing variable", () => {
  for (const name of ["GOOGLE_SA_CLIENT_EMAIL", "GOOGLE_SA_PRIVATE_KEY", "TYMO_MEETING_HOST_EMAIL"]) {
    assert.throws(
      () => meetingConfigFromEnv({ ...googleEnv, [name]: "" }),
      (error) => error instanceof MeetingConfigError && error.message.includes(name),
    );
  }
  assert.throws(
    () => meetingConfigFromEnv({ TYMO_MEETING_PROVIDER: "google" }),
    /GOOGLE_SA_CLIENT_EMAIL, GOOGLE_SA_PRIVATE_KEY, TYMO_MEETING_HOST_EMAIL/,
  );
});

test("google: rejects bad addresses and keys without echoing them", () => {
  assert.throws(() => meetingConfigFromEnv({ ...googleEnv, GOOGLE_SA_CLIENT_EMAIL: "not-an-address" }), (error) =>
    error instanceof MeetingConfigError && !error.message.includes("not-an-address"));
  assert.throws(() => meetingConfigFromEnv({ ...googleEnv, TYMO_MEETING_HOST_EMAIL: "host" }), MeetingConfigError);

  const badKey = "-----BEGIN PRIVATE KEY-----\\nc2VjcmV0LXZhbHVl\\n-----END PRIVATE KEY-----";
  for (const value of [badKey, "secret-value-123", escapedPem.slice(0, 200)]) {
    assert.throws(
      () => meetingConfigFromEnv({ ...googleEnv, GOOGLE_SA_PRIVATE_KEY: value }),
      (error) =>
        error instanceof MeetingConfigError &&
        /GOOGLE_SA_PRIVATE_KEY/.test(error.message) &&
        !error.message.includes("c2VjcmV0") &&
        !error.message.includes("secret-value") &&
        !error.message.includes("BEGIN") &&
        error.cause === undefined,
    );
  }
  const { privateKey: ecKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  assert.throws(() => meetingConfigFromEnv({ ...googleEnv, GOOGLE_SA_PRIVATE_KEY: ecKey }), /RSA private key/);
});

test("no error message ever contains the private key", () => {
  const keyBody = pem.split("\n")[1];
  for (const env of [
    { ...googleEnv, TYMO_MEETING_MINUTES: "7" },
    { ...googleEnv, TYMO_MEETING_HOURS: "funday 09:00-17:00" },
    { ...googleEnv, TYMO_MEETING_TIME_ZONE: "Mars/Olympus" },
    { ...googleEnv, GOOGLE_SA_CLIENT_EMAIL: "" },
  ]) {
    assert.throws(() => meetingConfigFromEnv(env), (error) =>
      error instanceof MeetingConfigError && !error.message.includes(keyBody) && !error.stack.includes(keyBody));
  }
});

test("validates the time zone with Luxon", () => {
  assert.equal(meetingConfigFromEnv({ TYMO_MEETING_TIME_ZONE: "Europe/London" }).timeZone, "Europe/London");
  for (const zone of ["Mars/Olympus", "Central", "America/Chicag0"]) {
    assert.throws(() => meetingConfigFromEnv({ TYMO_MEETING_TIME_ZONE: zone }), /TYMO_MEETING_TIME_ZONE/);
  }
});

test("validates whole-number settings within their bounds", () => {
  const cases = [
    ["TYMO_MEETING_MINUTES", 15, 120],
    ["TYMO_MEETING_BUFFER", 0, 120],
    ["TYMO_MEETING_MAX_PER_DAY", 1, 50],
    ["TYMO_MEETING_NOTICE_HOURS", 0, 336],
    ["TYMO_MEETING_WINDOW_DAYS", 1, 90],
  ];
  const keys = {
    TYMO_MEETING_MINUTES: "minutes",
    TYMO_MEETING_BUFFER: "bufferMinutes",
    TYMO_MEETING_MAX_PER_DAY: "maxPerDay",
    TYMO_MEETING_NOTICE_HOURS: "noticeHours",
    TYMO_MEETING_WINDOW_DAYS: "windowDays",
  };
  for (const [name, min, max] of cases) {
    assert.equal(meetingConfigFromEnv({ [name]: String(min) })[keys[name]], min);
    assert.equal(meetingConfigFromEnv({ [name]: ` ${max} ` })[keys[name]], max);
    for (const bad of [String(min - 1), String(max + 1), "1.5", "-1", "30m", "abc", "1e2", "0x10"]) {
      assert.throws(
        () => meetingConfigFromEnv({ [name]: bad }),
        (error) => error instanceof MeetingConfigError && error.message === `${name} must be a whole number from ${min} to ${max}.`,
        `${name}=${bad}`,
      );
    }
  }
});

test("hours: day ranges, single days, full names, any case and spacing", () => {
  assert.deepEqual(parseMeetingHours("mon-fri 09:00-17:00"), parseMeetingHours("  MON-Fri   9:00-17:00 "));
  assert.deepEqual(parseMeetingHours("wed 10:00-11:30"), {
    1: [], 2: [], 3: [["10:00", "11:30"]], 4: [], 5: [], 6: [], 7: [],
  });
  assert.deepEqual(parseMeetingHours("monday-tuesday 08:00-09:00, Sunday 12:00-13:00"), {
    1: [["08:00", "09:00"]], 2: [["08:00", "09:00"]], 3: [], 4: [], 5: [], 6: [], 7: [["12:00", "13:00"]],
  });
  assert.deepEqual(parseMeetingHours("sat-sun 00:00-24:00")[6], [["00:00", "24:00"]]);
});

test("hours: comma groups, multiple ranges per day and touching ranges, sorted", () => {
  assert.deepEqual(parseMeetingHours("mon-thu 09:00-17:00, fri 09:00-12:00"), {
    1: weekdays, 2: weekdays, 3: weekdays, 4: weekdays, 5: [["09:00", "12:00"]], 6: [], 7: [],
  });
  const hours = parseMeetingHours("mon 13:00-17:00 09:00-12:00, mon 12:00-13:00");
  assert.deepEqual(hours[1], [["09:00", "12:00"], ["12:00", "13:00"], ["13:00", "17:00"]]);
});

test("hours: rejects overlaps, bad times, reversed ranges and bad grammar", () => {
  for (const text of [
    "",
    "   ",
    "mon-fri",
    "09:00-17:00",
    "mon-fri 09:00-17:00,",
    ", mon 09:00-10:00",
    "funday 09:00-17:00",
    "fri-mon 09:00-17:00",
    "mon-fri-sat 09:00-17:00",
    "mon 9-17",
    "mon 09:00",
    "mon 09:00-17:00pm",
    "mon 25:00-26:00",
    "mon 09:60-10:00",
    "mon 24:00-24:30",
    "mon 09:00-24:30",
    "mon 17:00-09:00",
    "mon 09:00-09:00",
    "mon 09:00-12:00 11:00-13:00",
    "mon-fri 09:00-17:00, wed 16:00-18:00",
    "mon;tue 09:00-17:00",
  ]) {
    assert.throws(() => parseMeetingHours(text), MeetingConfigError, JSON.stringify(text));
  }
  assert.throws(() => parseMeetingHours("mon 09:00-12:00 11:00-13:00"), /09:00-12:00 and 11:00-13:00 overlap/);
  assert.throws(() => parseMeetingHours("mon 17:00-09:00"), /must end after it starts/);
  assert.throws(() => meetingConfigFromEnv({ TYMO_MEETING_HOURS: "mon 25:00-26:00" }), /TYMO_MEETING_HOURS/);
});
