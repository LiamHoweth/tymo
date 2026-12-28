import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { meetingConfigFromEnv } from "./meeting-config.mjs";
import { createMeetingProvider } from "./meeting-google.mjs";
import { createMeetingHandler, renderSchedulePage, zoneName } from "./meeting-http.mjs";
import { createMemoryMeetingStore } from "./quote-store.mjs";

const requestId = "3f9c1a2b-7d4e-4c8f-a1b2-c3d4e5f60718";
const otherId = "9a1b2c3d-4e5f-4061-8a7b-6c5d4e3f2a1b";
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const managePath = /^\/meeting\/([A-Za-z0-9_-]{43})$/;
const start = Date.parse("2026-12-07T12:00:00Z");
const firstSlot = "2026-12-07T15:00:00.000Z";
const secondSlot = "2026-12-07T15:30:00.000Z";
const thirdSlot = "2026-12-07T16:00:00.000Z";
const config = {
  provider: "fake", timeZone: "UTC", hours: {}, minutes: 30, bufferMinutes: 0, maxPerDay: 3, noticeHours: 1, windowDays: 10,
  hostName: "Example Host", google: null,
};
const fields = {
  _gotcha: "",
  business: " Example Fieldhouse ",
  name: " Avery Tester ",
  email: "avery@example.test",
  website: "example.test/book",
  offerings: "Two turf fields\r\n60-minute rentals",
  booking_workflow: "",
  availability: "",
  pricing_and_policies: "",
  demo_priorities: "Deposits and rain-outs",
  slot_start: firstSlot,
  time_zone: "America/New_York",
};

/** A tiny slot engine: 15:00, 15:30 and 16:00 UTC every day of the window, closed by notice, busy time and the daily cap. */
const engine = {
  slotWindow(cfg, now) {
    const first = new Date(now).toISOString().slice(0, 10);
    const last = new Date(Date.parse(`${first}T00:00:00Z`) + (cfg.windowDays - 1) * 86_400_000).toISOString().slice(0, 10);
    return { firstDate: first, lastDate: last };
  },
  generateSlots({ config: cfg, from, days, now, busy = [], bookedPerDay = {} }) {
    const { firstDate, lastDate } = engine.slotWindow(cfg, now);
    const result = { timeZone: cfg.timeZone, minutes: cfg.minutes, firstDate, lastDate, days: [] };
    for (let index = 0; index < days; index += 1) {
      const date = new Date(Date.parse(`${from}T00:00:00Z`) + index * 86_400_000).toISOString().slice(0, 10);
      if (date < firstDate || date > lastDate) continue;
      const slots = ["15:00", "15:30", "16:00"].map((time) => `${date}T${time}:00.000Z`).filter((slot) => {
        const begin = Date.parse(slot) - cfg.bufferMinutes * 60_000;
        const end = Date.parse(slot) + (cfg.minutes + cfg.bufferMinutes) * 60_000;
        return Date.parse(slot) >= new Date(now).getTime() + cfg.noticeHours * 3_600_000
          && !busy.some((b) => Date.parse(b.start) < end && Date.parse(b.end) > begin)
          && (bookedPerDay[date] ?? 0) < cfg.maxPerDay;
      });
      result.days.push({ date, slots });
    }
    return result;
  },
  isOpenSlot: (result, instant) => result.days.some((day) => day.slots.some((slot) => Date.parse(slot) === Date.parse(instant))),
  slotEnd: (cfg, instant) => new Date(Date.parse(instant) + cfg.minutes * 60_000).toISOString(),
};

class ProviderError extends Error {
  constructor(code) {
    super(`provider ${code}`);
    this.code = code;
  }
}

/** A calendar in memory that records every call. `fail.<method>` makes that method throw. */
function fakeProvider({ busy = [] } = {}) {
  const provider = {
    busy: [...busy],
    events: new Map(),
    calls: { freeBusy: 0, createEvent: [], moveEvent: [], cancelEvent: [] },
    fail: {},
    async freeBusy({ timeMin, timeMax }) {
      provider.calls.freeBusy += 1;
      if (provider.fail.freeBusy) throw new ProviderError(provider.fail.freeBusy);
      return provider.busy.filter((b) => Date.parse(b.start) < Date.parse(timeMax) && Date.parse(b.end) > Date.parse(timeMin));
    },
    async createEvent(event) {
      provider.calls.createEvent.push(event);
      if (provider.fail.createEvent) throw new ProviderError(provider.fail.createEvent);
      const eventId = event.id.replace(/-/g, "");
      provider.events.set(eventId, { start: event.startsAt, end: event.endsAt });
      return { eventId, meetUrl: "https://meet.google.com/abc-defg-hij" };
    },
    async moveEvent({ eventId, startsAt, endsAt }) {
      provider.calls.moveEvent.push({ eventId, startsAt, endsAt });
      if (provider.fail.moveEvent) throw new ProviderError(provider.fail.moveEvent);
      provider.events.set(eventId, { start: startsAt, end: endsAt });
      return { meetUrl: "https://meet.google.com/abc-defg-hij" };
    },
    async cancelEvent({ eventId }) {
      provider.calls.cancelEvent.push(eventId);
      if (provider.fail.cancelEvent) throw new ProviderError(provider.fail.cancelEvent);
      provider.events.delete(eventId);
    },
  };
  return provider;
}

async function listen(t, options = {}) {
  const clock = { now: options.at ?? start };
  const store = "store" in options ? options.store : createMemoryMeetingStore({ now: () => new Date(clock.now) });
  const provider = "provider" in options ? options.provider : fakeProvider();
  const emailed = [];
  const meetings = createMeetingHandler({
    store,
    provider,
    config: "config" in options ? options.config : config,
    behindRailway: options.behindRailway ?? false,
    notify: options.notify ?? (async (meeting) => { emailed.push(meeting); return { sent: true, to: ["team@example.test"] }; }),
    now: () => new Date(clock.now),
    env: options.env ?? {},
    engine: "engine" in options ? options.engine : engine,
  });
  const server = createServer((request, response) => meetings.handle(request, response, request.url.split("?", 1)[0]));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}`, store, provider, emailed, clock, meetings };
}

const entriesOf = (values) => (Array.isArray(values) ? values : Object.entries(values));

function book(base, values = fields, headers = {}) {
  const body = new FormData();
  for (const [key, value] of entriesOf(values)) body.append(key, value);
  return fetch(`${base}/api/meetings`, { method: "POST", body, headers: { Accept: "application/json", ...headers }, redirect: "manual" });
}

function bookNatively(base, values = fields, headers = {}) {
  return fetch(`${base}/api/meetings`, {
    method: "POST", body: new URLSearchParams(entriesOf(values)), headers: { Accept: "text/html", ...headers }, redirect: "manual",
  });
}

function manage(base, token, values, headers = {}) {
  return fetch(`${base}/api/meetings/${token}`, {
    method: "POST", body: new URLSearchParams(values), headers: { Accept: "application/json", ...headers }, redirect: "manual",
  });
}

let client = 0;
/** Behind Railway each call can come from its own client (X-Real-IP), to stay under the booking rate limit. */
const newClient = () => ({ "X-Real-IP": `192.0.2.${(client += 1) % 250}` });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const taken = { ok: false, code: "slot_taken", message: "That time was just booked. Pick another." };

test("lists open times without the host's name, one calendar call per range per minute", async (t) => {
  const { base, provider, clock } = await listen(t, { provider: fakeProvider({ busy: [{ start: secondSlot, end: thirdSlot }] }) });
  const response = await fetch(`${base}/api/meetings/slots?from=2026-12-07&days=2`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    ok: true, timeZone: "UTC", minutes: 30, firstDate: "2026-12-07", lastDate: "2026-12-16",
    days: [
      { date: "2026-12-07", slots: [firstSlot, thirdSlot] },
      { date: "2026-12-08", slots: ["2026-12-08T15:00:00.000Z", "2026-12-08T15:30:00.000Z", "2026-12-08T16:00:00.000Z"] },
    ],
  });
  assert.equal(provider.calls.freeBusy, 1);

  // Cached for 60 seconds per range.
  await fetch(`${base}/api/meetings/slots?from=2026-12-07&days=2`);
  assert.equal(provider.calls.freeBusy, 1);
  await fetch(`${base}/api/meetings/slots?from=2026-12-08&days=2`);
  assert.equal(provider.calls.freeBusy, 2, "another range is its own call");
  clock.now += 59_000;
  await fetch(`${base}/api/meetings/slots?from=2026-12-07&days=2`);
  assert.equal(provider.calls.freeBusy, 2);
  clock.now += 2_000;
  await fetch(`${base}/api/meetings/slots?from=2026-12-07&days=2`);
  assert.equal(provider.calls.freeBusy, 3, "refreshed after a minute");

  // Defaults: today and 35 days, clipped to the window.
  const defaults = await (await fetch(`${base}/api/meetings/slots`)).json();
  assert.equal(defaults.days.length, 10);
  assert.equal(defaults.days[0].date, "2026-12-07");

  for (const query of ["from=2026-13-01", "from=Dec%207", "days=0", "days=43", "days=two", "from=2026-12-07&days=-1"]) {
    const bad = await fetch(`${base}/api/meetings/slots?${query}`);
    assert.equal(bad.status, 400, query);
    assert.equal((await bad.json()).code, "invalid");
  }
  assert.equal((await fetch(`${base}/api/meetings/slots`, { method: "POST" })).status, 405);

  // A failing calendar is a 503 in words, and isn't cached.
  provider.fail.freeBusy = "unavailable";
  const warn = t.mock.method(console, "warn", () => {});
  const down = await fetch(`${base}/api/meetings/slots?from=2026-12-09&days=1`);
  assert.equal(down.status, 503);
  assert.deepEqual(await down.json(), { ok: false, code: "unavailable", message: "Booking is temporarily unavailable. Please try again soon." });
  assert.equal(warn.mock.callCount(), 1);
});

test("books a slot: holds it, re-checks the calendar, creates the event, confirms, then emails the team once", async (t) => {
  const { base, store, provider, emailed } = await listen(t, { env: { TYMO_WEB_URL: "https://tymo.example.test/" } });
  const response = await book(base, { ...fields, _request_id: requestId });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.match(body.meeting.manageUrl, managePath);
  const token = managePath.exec(body.meeting.manageUrl)[1];
  assert.deepEqual(body, {
    ok: true,
    meeting: {
      startsAt: firstSlot, endsAt: secondSlot, timeZone: "America/New_York",
      meetUrl: "https://meet.google.com/abc-defg-hij", manageUrl: `/meeting/${token}`, hostName: "Example Host",
    },
  });

  const [event] = provider.calls.createEvent;
  assert.equal(event.id, requestId);
  assert.equal(event.startsAt, firstSlot);
  assert.equal(event.endsAt, secondSlot);
  assert.equal(event.timeZone, "UTC");
  assert.equal(event.summary, "Tymo demo · Example Fieldhouse");
  assert.deepEqual(event.attendee, { email: "avery@example.test", name: "Avery Tester" });
  assert.equal(event.description, [
    "Tymo demo for Example Fieldhouse.",
    "",
    "Name: Avery Tester",
    "Email: avery@example.test",
    "Website: https://example.test/book",
    "",
    "What do people book with you?",
    "Two turf fields\n60-minute rentals",
    "",
    "What would you like to see in your demo?",
    "Deposits and rain-outs",
    "",
    `Reschedule or cancel: https://tymo.example.test/meeting/${token}`,
  ].join("\n"));

  const saved = await store.meetingById(requestId);
  assert.equal(saved.status, "booked");
  assert.equal(saved.eventId, requestId.replace(/-/g, ""));
  assert.equal(saved.timeZone, "America/New_York");
  assert.equal(saved.bookingWorkflow, null);

  await settle();
  assert.equal(emailed.length, 1);
  assert.equal(emailed[0].kind, "demo_meeting");
  assert.equal(emailed[0].id, requestId);
  assert.equal(emailed[0].hostTimeZone, "UTC");
  assert.equal(emailed[0].meetUrl, "https://meet.google.com/abc-defg-hij");
  assert.equal(emailed[0].manageUrl, `https://tymo.example.test/meeting/${token}`);
  assert.deepEqual(store.rows.get(requestId).emailRecord, { status: "sent", detail: null, to: "team@example.test" });

  // The slot is gone from the list straight away.
  const list = await (await fetch(`${base}/api/meetings/slots?from=2026-12-07&days=1`)).json();
  assert.deepEqual(list.days[0].slots, [secondSlot, thirdSlot]);
});

test("a native post books and redirects to the manage page; the link uses this host without a public URL", async (t) => {
  const { base, provider } = await listen(t);
  const response = await bookNatively(base, { ...fields, time_zone: "Not/AZone" });
  assert.equal(response.status, 303);
  assert.match(response.headers.get("location"), /^\/meeting\/[A-Za-z0-9_-]{43}\?booked=1$/);
  const token = /^\/meeting\/([A-Za-z0-9_-]{43})/.exec(response.headers.get("location"))[1];
  assert.ok(provider.calls.createEvent[0].description.endsWith(`Reschedule or cancel: ${base}/meeting/${token}`));
  assert.match(provider.calls.createEvent[0].id, uuid, "a post without a request id gets one");
  const meeting = await (await fetch(`${base}/api/meetings/${token}`)).json();
  assert.equal(meeting.meeting.timeZone, "UTC", "an unknown zone falls back to the host's");

  const taken409 = await bookNatively(base);
  assert.equal(taken409.status, 303);
  assert.equal(taken409.headers.get("location"), "/company-intake.html?meeting=taken#book");
  const invalid = await bookNatively(base, { ...fields, email: "nope" });
  assert.equal(invalid.headers.get("location"), "/company-intake.html?meeting=error#book");
});

test("a time from the no-script list and an empty script field together still book", async (t) => {
  const { base } = await listen(t);
  const response = await bookNatively(base, [...Object.entries(fields), ["slot_start", ""], ["time_zone", "UTC"]], { Accept: "application/json" });
  assert.equal(response.status, 201);
  const reversed = await book(base, [["slot_start", ""], ...Object.entries({ ...fields, slot_start: secondSlot })]);
  assert.equal(reversed.status, 201);
  assert.equal((await reversed.json()).meeting.startsAt, secondSlot);
});

test("refuses times off the grid, outside the window or inside the notice, and invalid details, with 400", async (t) => {
  const { base, provider } = await listen(t, { behindRailway: true });
  for (const slot_start of [
    "2026-12-07T15:10:00.000Z", "2026-12-07T12:30:00.000Z", "2026-12-20T15:00:00.000Z", "2026-12-06T15:00:00.000Z",
    "2026-12-07T15:00:00", "tomorrow", "",
  ]) {
    const response = await book(base, { ...fields, slot_start }, newClient());
    assert.equal(response.status, 400, slot_start);
    assert.equal((await response.json()).code, "invalid", slot_start);
  }
  assert.equal(provider.calls.createEvent.length, 0);
});

test("checks the contact fields and answers like the intake, with only what people book required", async (t) => {
  const fresh = async () => (await listen(t)).base;
  for (const change of [
    { business: "" }, { name: "" }, { email: "nope" }, { website: "javascript:alert(1)" }, { offerings: " " },
    { offerings: "x".repeat(4001) }, { demo_priorities: "x".repeat(3001) }, { _request_id: "not-a-uuid" },
  ]) {
    const response = await book(await fresh(), { ...fields, ...change });
    assert.equal(response.status, 400, JSON.stringify(change).slice(0, 60));
    assert.equal((await response.json()).code, "invalid");
  }
  assert.deepEqual(await (await book(await fresh(), { ...fields, offerings: "" })).json(), {
    ok: false, code: "invalid", message: "Tell us what people book with you.",
  });
  assert.deepEqual(await (await book(await fresh(), { ...fields, offerings: "x".repeat(4001) })).json(), {
    ok: false, code: "invalid", message: "Keep your answer to “What do people book with you?” within 4,000 characters.",
  });
  const unknown = await book(await fresh(), { ...fields, phone: "555-0100" });
  assert.equal(unknown.status, 400);
  assert.equal((await book(await fresh(), [...Object.entries(fields), ["email", "dupe@example.test"]])).status, 400);
  const json = await fetch(`${await fresh()}/api/meetings`, { method: "POST", body: JSON.stringify(fields), headers: { "Content-Type": "application/json" } });
  assert.equal(json.status, 415);
  assert.equal((await fetch(`${await fresh()}/api/meetings`)).status, 405);
});

test("two people on the same time: exactly one gets it", async (t) => {
  const { base, provider } = await listen(t);
  const responses = await Promise.all([
    book(base, { ...fields, _request_id: requestId }),
    book(base, { ...fields, _request_id: otherId, email: "jordan@example.test" }),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  assert.deepEqual(await responses.find((response) => response.status === 409).json(), taken);
  assert.equal(provider.calls.createEvent.length, 1);
});

test("the memory store's hold is the referee even when the earlier checks pass for both", async () => {
  const store = createMemoryMeetingStore({ now: () => new Date(start) });
  const meeting = (id) => ({ id, name: "Avery Tester", business: "Example", email: "a@example.test", offerings: "Fields", startsAt: firstSlot, endsAt: secondSlot, timeZone: "UTC", tokenHash: sha256(id) });
  const results = await Promise.all([store.holdMeeting(meeting(requestId)), store.holdMeeting(meeting(otherId))]);
  assert.deepEqual(results, [true, false]);
  await store.failMeeting(requestId);
  assert.equal(await store.holdMeeting(meeting(otherId)), true, "a failed hold frees the slot");
});

test("a calendar or provider failure frees the slot and answers in words", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { base, store, provider, emailed } = await listen(t, { behindRailway: true });

  // The host filled the time from their own calendar after the list loaded.
  provider.busy.push({ start: "2026-12-07T15:10:00.000Z", end: "2026-12-07T15:20:00.000Z" });
  const busy = await book(base, { ...fields, _request_id: requestId }, newClient());
  assert.equal(busy.status, 409);
  assert.deepEqual(await busy.json(), taken);
  assert.equal((await store.meetingById(requestId)).status, "failed");
  provider.busy.length = 0;

  provider.fail.createEvent = "unavailable";
  const down = await book(base, { ...fields, _request_id: otherId }, newClient());
  assert.equal(down.status, 503);
  assert.deepEqual(await down.json(), { ok: false, code: "unavailable", message: "We couldn’t book that time. Please try again in a minute." });
  assert.equal((await store.meetingById(otherId)).status, "failed");
  assert.deepEqual(provider.calls.cancelEvent, [otherId.replace(/-/g, "")], "an event the lost answer may have made is cancelled");

  provider.fail.createEvent = "rejected";
  assert.equal((await book(base, fields, newClient())).status, 503);
  assert.equal(provider.calls.cancelEvent.length, 1, "a refused create made nothing to cancel");

  provider.fail.freeBusy = "unavailable";
  assert.equal((await book(base, fields, newClient())).status, 503);
  delete provider.fail.freeBusy;

  // Saving the booking fails after the event exists: the event is cancelled too.
  delete provider.fail.createEvent;
  const confirm = store.confirmMeeting;
  store.confirmMeeting = async () => { throw new Error("db down"); };
  assert.equal((await book(base, fields, newClient())).status, 503);
  assert.equal(provider.events.size, 0);
  store.confirmMeeting = confirm;
  assert.ok(warn.mock.callCount() >= 4);

  // The same request id retried after a failure books, under a new event id.
  const retried = await book(base, { ...fields, _request_id: otherId }, newClient());
  assert.equal(retried.status, 201);
  assert.equal((await store.meetingById(otherId)).status, "booked");
  assert.notEqual(provider.calls.createEvent.at(-1).id, otherId);
  await settle();
  assert.deepEqual(emailed.map((meeting) => meeting.id), [otherId], "only the confirmed booking is emailed");
});

test("the same request id replayed returns the same booking without booking twice", async (t) => {
  const { base, provider, emailed } = await listen(t);
  const first = await (await book(base, { ...fields, _request_id: requestId })).json();
  const again = await book(base, { ...fields, _request_id: requestId });
  assert.equal(again.status, 201);
  assert.deepEqual(await again.json(), first);
  const [one, two] = await Promise.all([
    book(base, { ...fields, _request_id: otherId, slot_start: secondSlot }),
    book(base, { ...fields, _request_id: otherId, slot_start: secondSlot }),
  ]);
  assert.deepEqual(await one.json(), await two.json(), "a concurrent retry waits for the first");
  assert.equal(provider.calls.createEvent.length, 2);
  await settle();
  assert.equal(emailed.length, 2);
});

test("pretends success for the honeypot without holding, booking or emailing", async (t) => {
  const { base, store, provider, emailed } = await listen(t);
  const response = await book(base, { ...fields, _gotcha: "https://spam.example.test" });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { ok: true, meeting: null });
  assert.equal((await bookNatively(base, { _gotcha: "bot" })).headers.get("location"), "/company-intake.html#book");
  assert.equal(store.rows.size, 0);
  assert.equal(provider.calls.createEvent.length, 0);
  await settle();
  assert.equal(emailed.length, 0);
});

test("refuses cross-site posts", async (t) => {
  const { base, store } = await listen(t);
  const other = await book(base, fields, { Origin: "https://another.example.test" });
  assert.equal(other.status, 403);
  assert.deepEqual(await other.json(), { ok: false, code: "forbidden", message: "Book your demo from the Tymo website." });
  assert.equal((await book(base, fields, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  const native = await bookNatively(base, fields, { Origin: "https://another.example.test" });
  assert.equal(native.headers.get("location"), "/company-intake.html?meeting=error#book");
  assert.equal(store.rows.size, 0);
  const sameSite = await book(base, fields, { Origin: base, "Sec-Fetch-Site": "same-origin" });
  assert.equal(sameSite.status, 201);
});

test("allows 5 booking attempts per client every 10 minutes", async (t) => {
  const { base } = await listen(t);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await book(base, { ...fields, _gotcha: "bot" })).status, 201);
  }
  const limited = await book(base, fields);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.deepEqual(await limited.json(), { ok: false, code: "rate_limited", message: "Too many requests. Please wait and try again." });
});

test("the manage link reads, moves and cancels a booking", async (t) => {
  const { base, store, provider } = await listen(t);
  const booked = await (await book(base, { ...fields, _request_id: requestId })).json();
  const token = managePath.exec(booked.meeting.manageUrl)[1];

  const read = await fetch(`${base}/api/meetings/${token}`);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.deepEqual(await read.json(), {
    ok: true,
    meeting: {
      startsAt: firstSlot, endsAt: secondSlot, timeZone: "America/New_York", status: "booked",
      meetUrl: "https://meet.google.com/abc-defg-hij", business: "Example Fieldhouse", name: "Avery Tester", hostName: "Example Host",
    },
  });
  for (const path of [`/api/meetings/${"A".repeat(43)}`, "/api/meetings/short", `/api/meetings/${token}x`]) {
    const missing = await fetch(`${base}${path}`);
    assert.equal(missing.status, 404, path);
    assert.equal((await missing.json()).code, "not_found");
  }

  // Someone else takes the third slot; moving onto it is refused.
  assert.equal((await book(base, { ...fields, _request_id: otherId, slot_start: thirdSlot })).status, 201);
  assert.deepEqual(await (await manage(base, token, { action: "move", slot_start: thirdSlot })).json(), taken);
  assert.equal((await manage(base, token, { action: "move", slot_start: "2026-12-07T15:45:00.000Z" })).status, 400);
  assert.equal((await manage(base, token, { action: "rename" })).status, 400);

  // The calendar shows the booking's own (merged) busy block: it doesn't block its own move.
  provider.busy.push({ start: firstSlot, end: secondSlot });
  const moved = await manage(base, token, { action: "move", slot_start: secondSlot });
  assert.equal(moved.status, 200);
  assert.deepEqual((await moved.json()).meeting, {
    startsAt: secondSlot, endsAt: thirdSlot, timeZone: "America/New_York", status: "booked",
    meetUrl: "https://meet.google.com/abc-defg-hij", business: "Example Fieldhouse", name: "Avery Tester", hostName: "Example Host",
  });
  assert.deepEqual(provider.calls.moveEvent, [{ eventId: requestId.replace(/-/g, ""), startsAt: secondSlot, endsAt: thirdSlot }]);
  provider.busy.length = 0;

  // A failed move puts the booking back.
  const warn = t.mock.method(console, "warn", () => {});
  provider.fail.moveEvent = "unavailable";
  assert.equal((await manage(base, token, { action: "move", slot_start: firstSlot })).status, 503);
  assert.equal((await store.meetingByTokenHash(sha256(token))).startsAt, secondSlot);
  delete provider.fail.moveEvent;
  assert.equal(warn.mock.callCount(), 1);

  const native = await manage(base, token, { action: "cancel" }, { Accept: "text/html" });
  assert.equal(native.status, 303);
  assert.equal(native.headers.get("location"), `/meeting/${token}`);
  assert.equal((await store.meetingByTokenHash(sha256(token))).status, "cancelled");
  assert.deepEqual(provider.calls.cancelEvent, [requestId.replace(/-/g, "")]);
  const again = await manage(base, token, { action: "cancel" });
  assert.equal(again.status, 200, "cancelling twice is fine");
  assert.equal((await again.json()).meeting.status, "cancelled");
  assert.equal((await manage(base, token, { action: "move", slot_start: firstSlot })).status, 409);
  const list = await (await fetch(`${base}/api/meetings/slots?from=2026-12-07&days=1`)).json();
  assert.deepEqual(list.days[0].slots, [firstSlot, secondSlot], "the cancelled time is open again");

  const crossSite = await manage(base, token, { action: "cancel" }, { Origin: "https://another.example.test", Accept: "text/html" });
  assert.equal(crossSite.status, 303);
  assert.equal(crossSite.headers.get("location"), `/meeting/${token}?meeting=error`);
});

test("stores only the manage token's SHA-256", async (t) => {
  const { base, store } = await listen(t);
  const body = await (await book(base, { ...fields, _request_id: requestId })).json();
  const token = managePath.exec(body.meeting.manageUrl)[1];
  assert.equal(Buffer.from(token, "base64url").length, 32);
  const row = store.rows.get(requestId);
  assert.equal(row.tokenHash, sha256(token));
  assert.ok(!JSON.stringify([...store.rows.values()]).includes(token));
  assert.ok(!JSON.stringify(await store.meetingById(requestId)).includes(row.tokenHash), "reads never return the hash");
});

test("answers 503 in words when the store, provider or config is missing", async (t) => {
  for (const missing of ["store", "provider", "config"]) {
    const { base } = await listen(t, { [missing]: null });
    const slots = await fetch(`${base}/api/meetings/slots`);
    assert.equal(slots.status, 503, missing);
    assert.deepEqual(await slots.json(), { ok: false, code: "unavailable", message: "Booking is temporarily unavailable. Please try again soon." });
    const booking = await book(base);
    assert.equal(booking.status, 503, missing);
    assert.equal((await book(base, { ...fields, email: "nope" })).status, 400, "invalid details still say what to fix");
    assert.equal((await bookNatively(base)).headers.get("location"), "/company-intake.html?meeting=error#book");
    assert.equal((await manage(base, "A".repeat(43), { action: "cancel" })).status, 503);
  }
  const { base } = await listen(t, { store: null });
  assert.equal((await fetch(`${base}/api/meetings/${"A".repeat(43)}`)).status, 503);
});

test("the page's no-script list holds the next five open days, or says why it can't", async (t) => {
  const { meetings, provider } = await listen(t);
  const fallback = await meetings.fallbackSlots();
  assert.equal(fallback.timeZone, "UTC");
  assert.deepEqual(fallback.days.map((day) => day.date), ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]);
  assert.equal(provider.calls.freeBusy, 1);
  await meetings.slots("2026-12-07", 35);
  assert.equal(provider.calls.freeBusy, 1, "shares the default range's cache with the page script");

  const warn = t.mock.method(console, "warn", () => {});
  const down = await listen(t, { provider: { ...fakeProvider(), freeBusy: async () => { throw new ProviderError("unavailable"); } } });
  assert.equal(await down.meetings.fallbackSlots(), null);
  const slow = await listen(t, { provider: { ...fakeProvider(), freeBusy: () => new Promise(() => {}) } });
  assert.equal(await slow.meetings.fallbackSlots({ timeoutMs: 20 }), null);
  assert.equal(await (await listen(t, { config: null })).meetings.fallbackSlots(), null);
  assert.equal(warn.mock.callCount(), 2);
});

test("books end to end with the real slot rules and the fake calendar", async (t) => {
  const realConfig = meetingConfigFromEnv({ NODE_ENV: "test" });
  assert.equal(realConfig.provider, "fake");
  const { base, store } = await listen(t, { config: realConfig, provider: createMeetingProvider(realConfig), engine: null, at: start });
  const list = await (await fetch(`${base}/api/meetings/slots`)).json();
  assert.equal(list.ok, true);
  assert.equal(list.timeZone, realConfig.timeZone);
  const slot = list.days.find((day) => day.slots.length > 0).slots[0];
  const response = await book(base, { ...fields, slot_start: slot, _request_id: requestId });
  assert.equal(response.status, 201);
  const { meeting } = await response.json();
  assert.equal(meeting.startsAt, slot);
  assert.equal(Date.parse(meeting.endsAt) - Date.parse(slot), realConfig.minutes * 60_000);
  assert.equal((await store.meetingById(requestId)).status, "booked");
  assert.equal((await book(base, { ...fields, slot_start: slot, _request_id: otherId })).status, 409);
});

const page = Buffer.from([
  "<main>",
  '<form id="meeting-form" class="meeting-form" action="/api/meetings" method="post">',
  "<noscript><!-- slot-fallback --></noscript>",
  '<input name="business">',
  '<p class="meeting-status" role="status" data-meeting-status hidden></p>',
  "</form></main>",
].join(""));
const retryInput = /<form id="meeting-form" class="meeting-form" action="\/api\/meetings" method="post"><input type="hidden" name="_request_id" value="([\da-f-]{36})">/;

test("renders the schedule page: a retry id, the no-script slot list and native post states", () => {
  const fallbackSlots = {
    timeZone: "America/Chicago",
    days: [
      { date: "2026-12-07", slots: ["2026-12-07T15:00:00.000Z", "2026-12-07T15:30:00.000Z"] },
      { date: "2026-12-08", slots: ["2026-12-08T21:30:00.000Z"] },
    ],
  };
  const plain = renderSchedulePage(page, { fallbackSlots, timeZone: "America/Chicago" }).toString();
  assert.match(retryInput.exec(plain)[1], uuid);
  assert.notEqual(retryInput.exec(renderSchedulePage(page, { fallbackSlots }).toString())[1], retryInput.exec(plain)[1]);
  assert.ok(plain.includes(
    '<noscript><fieldset class="slot-fallback"><legend>Pick a time <span>(times in Central Time)</span></legend>'
    + '<input type="hidden" name="time_zone" value="America/Chicago">'
    + '<div class="slot-fallback-day" role="group" aria-labelledby="slot-day-2026-12-07"><p class="slot-fallback-date" id="slot-day-2026-12-07">Monday, December 7</p>'
    + '<label class="slot-fallback-option"><input type="radio" name="slot_start" value="2026-12-07T15:00:00.000Z" required> 9:00 AM</label>'
    + '<label class="slot-fallback-option"><input type="radio" name="slot_start" value="2026-12-07T15:30:00.000Z" required> 9:30 AM</label></div>'
    + '<div class="slot-fallback-day" role="group" aria-labelledby="slot-day-2026-12-08"><p class="slot-fallback-date" id="slot-day-2026-12-08">Tuesday, December 8</p>'
    + '<label class="slot-fallback-option"><input type="radio" name="slot_start" value="2026-12-08T21:30:00.000Z" required> 3:30 PM</label></div>'
    + "</fieldset></noscript>",
  ));
  assert.ok(plain.includes('<p class="meeting-status" role="status" data-meeting-status hidden></p>'));
  assert.ok(!plain.includes("<!-- slot-fallback -->"));

  const unavailable = renderSchedulePage(page, { fallbackSlots: null, timeZone: "America/Chicago" }).toString();
  assert.ok(unavailable.includes('<fieldset class="slot-fallback"><legend>Pick a time</legend><p>Open times can’t be shown right now. Reload the page in a minute to try again.</p></fieldset>'));
  assert.ok(!unavailable.includes('name="slot_start"'));
  const none = renderSchedulePage(page, { fallbackSlots: { timeZone: "UTC", days: [] } }).toString();
  assert.ok(none.includes("<p>No times are open right now. Please check back soon.</p>"));

  const takenPage = renderSchedulePage(page, { state: "taken", fallbackSlots }).toString();
  assert.ok(takenPage.includes('<p class="meeting-status" role="status" data-meeting-status tabindex="-1" autofocus>That time was just booked. Pick another.</p>'));
  const errorPage = renderSchedulePage(page, { state: "error", fallbackSlots }).toString();
  assert.ok(errorPage.includes('data-meeting-status tabindex="-1" autofocus>We couldn’t book that time. Check your details and pick a time again.</p>'));
  for (const state of ["<script>", "", "TAKEN", "constructor", null]) {
    const other = renderSchedulePage(page, { state, fallbackSlots }).toString();
    assert.equal(other.replace(retryInput, ""), plain.replace(retryInput, ""), `state ${JSON.stringify(state)} changes nothing`);
  }

  const noForm = Buffer.from("<main><!-- slot-fallback --></main>");
  assert.equal(renderSchedulePage(noForm, { state: "taken" }), noForm);
  const withId = Buffer.from('<form id="meeting-form" class="meeting-form" action="/api/meetings" method="post"><input type="hidden" name="_request_id" value=""></form>');
  assert.equal(renderSchedulePage(withId, {}).toString().match(/name="_request_id"/g).length, 1);
  assert.equal(zoneName("America/New_York"), "Eastern Time");
});

test("two people on neighbouring times can't both break the buffer or the daily cap", async (t) => {
  const buffered = await listen(t, { config: { ...config, bufferMinutes: 30 } });
  const near = await Promise.all([
    book(buffered.base, { ...fields, _request_id: requestId }),
    book(buffered.base, { ...fields, _request_id: otherId, email: "jordan@example.test", slot_start: secondSlot }),
  ]);
  assert.deepEqual(near.map((response) => response.status).sort(), [201, 409]);
  assert.equal(buffered.provider.calls.createEvent.length, 1);

  const capped = await listen(t, { config: { ...config, maxPerDay: 1 } });
  const sameDay = await Promise.all([
    book(capped.base, { ...fields, _request_id: requestId }),
    book(capped.base, { ...fields, _request_id: otherId, email: "jordan@example.test", slot_start: thirdSlot }),
  ]);
  assert.deepEqual(sameDay.map((response) => response.status).sort(), [201, 409]);
  assert.equal(capped.provider.calls.createEvent.length, 1);
});

test("slot lookups are clipped to the window before the calendar is asked, and rate limited", async (t) => {
  const { base, provider } = await listen(t, { behindRailway: true });
  const headers = { "X-Real-IP": "198.51.100.7" };
  const early = await fetch(`${base}/api/meetings/slots?from=2000-01-01&days=42`, { headers });
  assert.equal(early.status, 200);
  assert.equal((await early.json()).days[0].date, "2026-12-07", "a date before the window starts at today");
  const calls = provider.calls.freeBusy;
  const late = await fetch(`${base}/api/meetings/slots?from=9999-01-01&days=1`, { headers });
  assert.equal(late.status, 400);
  assert.equal(provider.calls.freeBusy, calls, "a date after the window never reaches the calendar");

  for (let index = 2; index < 60; index += 1) await fetch(`${base}/api/meetings/slots?from=2026-12-07&days=1`, { headers });
  const limited = await fetch(`${base}/api/meetings/slots?from=2026-12-07&days=1`, { headers });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("behind Railway without a public URL, the invite carries no manage link built from request headers", async (t) => {
  const { base, provider } = await listen(t, { behindRailway: true });
  const response = await book(base, { ...fields, _request_id: requestId }, { ...newClient(), "X-Forwarded-Host": "evil.example" });
  assert.equal(response.status, 201);
  assert.ok(!provider.calls.createEvent[0].description.includes("evil.example"));
  assert.ok(!provider.calls.createEvent[0].description.includes("/meeting/"));
});

test("sends the visitor one confirmation per booking, and a failed one never fails the booking", async (t) => {
  const confirmed = [];
  const meetings = createMeetingHandler({
    store: createMemoryMeetingStore({ now: () => new Date(start) }), provider: fakeProvider(), config, notify: null,
    confirm: async (meeting) => { confirmed.push(meeting); throw new Error("mail down"); },
    now: () => new Date(start), env: { TYMO_WEB_URL: "https://example.test" }, engine,
  });
  const server = createServer((request, response) => meetings.handle(request, response, request.url));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = (extra) => fetch(`http://127.0.0.1:${server.address().port}/api/meetings`, {
    method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams({ ...fields, _request_id: requestId, ...extra }),
  });
  assert.equal((await post({ slot_start: "" })).status, 400);
  assert.equal(confirmed.length, 0);
  assert.equal((await post()).status, 201);
  assert.equal((await post()).status, 201);
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].email, "avery@example.test");
  assert.match(confirmed[0].manageUrl, /^https:\/\/example\.test\/meeting\//);
});
