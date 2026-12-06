import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { fakeBusyPattern, fakeMeetUrl, createFakeMeetingProvider } from "./meeting-fake.mjs";
import {
  MeetingProviderError, createMeetingProvider, googleCalendarBase, googleEventId, googleScopes, googleTokenUrl, meetUrlOf, signJwt,
} from "./meeting-google.mjs";
import { generateSlots } from "./meeting-slots.mjs";

// A throwaway key made for this test run only.
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const baseConfig = {
  provider: "google",
  timeZone: "America/Chicago",
  hours: {},
  minutes: 30,
  bufferMinutes: 15,
  maxPerDay: 6,
  noticeHours: 12,
  windowDays: 30,
  hostName: null,
  google: {
    clientEmail: "scheduler@example-project.iam.example.test",
    privateKey,
    hostEmail: "host@example.test",
    calendarId: "primary",
  },
};

const requestId = "3f8a1c2e-7b4d-4e9a-a1b2-c3d4e5f60718";
const eventId = "3f8a1c2e7b4d4e9aa1b2c3d4e5f60718";
const eventsUrl = `${googleCalendarBase}/calendars/primary/events`;
const meetLink = "https://meet.google.com/abc-defg-hij";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokenResponse = (token = "token-1", expiresIn = 3600) => json({ access_token: token, expires_in: expiresIn, token_type: "Bearer" });
const googleError = (status, reason) => json({ error: { code: status, message: "detail", errors: [{ reason, message: "detail" }] } }, status);

/**
 * A fetch that answers token requests with numbered tokens and every other
 * request from `handler(url, init, calls)`; every call is recorded.
 */
function fakeFetch(handler = () => json({})) {
  const calls = [];
  let tokens = 0;
  const fetch = async (url, init) => {
    const call = { url: String(url), method: init.method, headers: init.headers, body: init.body, signal: init.signal };
    calls.push(call);
    if (call.url === googleTokenUrl) {
      tokens += 1;
      return tokenResponse(`token-${tokens}`);
    }
    return handler(call.url, init, calls);
  };
  const apiCalls = () => calls.filter((c) => c.url !== googleTokenUrl);
  const tokenCalls = () => calls.filter((c) => c.url === googleTokenUrl);
  return { fetch, calls, apiCalls, tokenCalls };
}

function provider(fetch, { config = baseConfig, clock = { ms: Date.parse("2026-12-05T18:00:00Z") }, delays = [] } = {}) {
  return createMeetingProvider(config, {
    fetch,
    now: () => new Date(clock.ms),
    delay: async (ms) => {
      delays.push(ms);
    },
  });
}

const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

/** Asserts an error is a MeetingProviderError with the code, and that it leaks no secret or address. */
function isProviderError(code, status) {
  return (error) => {
    assert.ok(error instanceof MeetingProviderError, `got ${error}`);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    for (const secret of [privateKey.split("\n")[1], baseConfig.google.clientEmail, baseConfig.google.hostEmail, "guest@example.test"]) {
      assert.ok(!error.message.includes(secret), "message leaks nothing");
    }
    return true;
  };
}

const eventInput = {
  id: requestId,
  startsAt: "2026-12-08T20:00:00.000Z",
  endsAt: "2026-12-08T20:30:00.000Z",
  timeZone: "America/Chicago",
  summary: "Tymo demo · Example Courts",
  description: "Business: Example Courts\nManage: https://tymo.example.test/meeting/token",
  attendee: { email: "guest@example.test", name: "Avery Example" },
};

test("signs an RS256 JWT with the service account claims and exchanges it for a token", async () => {
  const google = fakeFetch(() => json({ calendars: { primary: { busy: [] } } }));
  const clock = { ms: Date.parse("2026-12-05T18:00:00.400Z") };
  await provider(google.fetch, { clock }).freeBusy({ timeMin: "2026-12-07T06:00:00Z", timeMax: "2026-12-08T06:00:00Z" });

  const [tokenCall] = google.tokenCalls();
  assert.equal(google.calls[0], tokenCall, "the token comes first");
  assert.equal(tokenCall.url, "https://oauth2.googleapis.com/token");
  assert.equal(tokenCall.method, "POST");
  assert.equal(tokenCall.headers["content-type"], "application/x-www-form-urlencoded");
  assert.ok(tokenCall.signal instanceof AbortSignal);
  const form = new URLSearchParams(tokenCall.body);
  assert.deepEqual([...form.keys()], ["grant_type", "assertion"]);
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");

  const [header, claims, signature] = form.get("assertion").split(".");
  assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
  const iat = Math.floor(clock.ms / 1000);
  assert.deepEqual(decode(claims), {
    iss: "scheduler@example-project.iam.example.test",
    sub: "host@example.test",
    scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy",
    aud: "https://oauth2.googleapis.com/token",
    iat,
    exp: iat + 3600,
  });
  assert.equal(googleScopes.split(" ").length, 2);
  const verified = createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature, "base64url"));
  assert.equal(verified, true);
  // A different key's public half does not verify it.
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
  assert.equal(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(other, Buffer.from(signature, "base64url")), false);
});

test("signJwt makes three base64url parts with no padding", () => {
  const jwt = signJwt({ a: "ü?>" }, privateKey);
  assert.match(jwt, /^[\w-]+\.[\w-]+\.[\w-]+$/);
  assert.deepEqual(decode(jwt.split(".")[1]), { a: "ü?>" });
});

test("caches the token until 60 seconds before it expires and shares one exchange", async () => {
  const google = fakeFetch(() => json({ calendars: { primary: { busy: [] } } }));
  const clock = { ms: Date.parse("2026-12-05T18:00:00Z") };
  const meetings = provider(google.fetch, { clock });
  const range = { timeMin: "2026-12-07T06:00:00Z", timeMax: "2026-12-08T06:00:00Z" };

  await Promise.all([meetings.freeBusy(range), meetings.freeBusy(range), meetings.freeBusy(range)]);
  assert.equal(google.tokenCalls().length, 1, "concurrent calls share one exchange");
  assert.deepEqual(google.apiCalls().map((c) => c.headers.authorization), Array(3).fill("Bearer token-1"));

  clock.ms += 3600_000 - 61_000;
  await meetings.freeBusy(range);
  assert.equal(google.tokenCalls().length, 1, "still cached 61 seconds before expiry");

  clock.ms += 2_000;
  await meetings.freeBusy(range);
  assert.equal(google.tokenCalls().length, 2, "refreshed inside the last minute");
  assert.equal(google.apiCalls().at(-1).headers.authorization, "Bearer token-2");
});

test("a failed token exchange is not cached", async () => {
  let fail = true;
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (url === googleTokenUrl) {
      if (fail) return json({ error: "invalid_grant", error_description: "Not a valid email." }, 400);
      return tokenResponse();
    }
    return json({ calendars: { primary: { busy: [] } } });
  };
  const meetings = provider(fetch);
  const range = { timeMin: "2026-12-07T06:00:00Z", timeMax: "2026-12-08T06:00:00Z" };
  await assert.rejects(meetings.freeBusy(range), (error) => {
    isProviderError("unavailable", 400)(error);
    assert.match(error.message, /sign-in failed with 400 \(invalid_grant\)/);
    return true;
  });
  fail = false;
  assert.deepEqual(await meetings.freeBusy(range), []);
  assert.deepEqual(calls, [googleTokenUrl, googleTokenUrl, `${googleCalendarBase}/freeBusy`]);
});

test("token answers without a token, or unreadable, are unavailable", async () => {
  for (const response of [() => json({ token_type: "Bearer" }), () => new Response("<html>", { status: 200 })]) {
    const meetings = provider(async () => response());
    await assert.rejects(meetings.cancelEvent({ eventId }), isProviderError("unavailable"));
  }
  const offline = provider(async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(offline.cancelEvent({ eventId }), isProviderError("unavailable"));
});

test("freeBusy posts the calendar id and returns busy intervals in ISO UTC", async () => {
  const google = fakeFetch(() =>
    json({
      kind: "calendar#freeBusy",
      calendars: {
        primary: {
          busy: [
            { start: "2026-12-07T10:00:00-06:00", end: "2026-12-07T10:30:00-06:00" },
            { start: "2026-12-07T20:00:00Z", end: "2026-12-07T21:00:00Z" },
          ],
        },
      },
    }),
  );
  const busy = await provider(google.fetch).freeBusy({ timeMin: "2026-12-07T06:00:00Z", timeMax: "2026-12-08T06:00:00.000Z" });
  assert.deepEqual(busy, [
    { start: "2026-12-07T16:00:00.000Z", end: "2026-12-07T16:30:00.000Z" },
    { start: "2026-12-07T20:00:00.000Z", end: "2026-12-07T21:00:00.000Z" },
  ]);
  const [call] = google.apiCalls();
  assert.equal(call.url, "https://www.googleapis.com/calendar/v3/freeBusy");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.authorization, "Bearer token-1");
  assert.equal(call.headers["content-type"], "application/json");
  assert.ok(call.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(call.body), {
    timeMin: "2026-12-07T06:00:00.000Z",
    timeMax: "2026-12-08T06:00:00.000Z",
    timeZone: "UTC",
    items: [{ id: "primary" }],
  });
});

test("freeBusy uses a named calendar and fails closed when Google has no answer for it", async () => {
  const config = { ...baseConfig, google: { ...baseConfig.google, calendarId: "calls@example.test" } };
  const range = { timeMin: "2026-12-07T06:00:00Z", timeMax: "2026-12-08T06:00:00Z" };
  const named = fakeFetch(() => json({ calendars: { "calls@example.test": { busy: [] } } }));
  assert.deepEqual(await provider(named.fetch, { config }).freeBusy(range), []);
  assert.deepEqual(JSON.parse(named.apiCalls()[0].body).items, [{ id: "calls@example.test" }]);

  const errors = fakeFetch(() => json({ calendars: { "calls@example.test": { errors: [{ domain: "global", reason: "notFound" }], busy: [] } } }));
  await assert.rejects(provider(errors.fetch, { config }).freeBusy(range), (error) => {
    isProviderError("unavailable")(error);
    assert.match(error.message, /notFound/);
    return true;
  });
  const empty = fakeFetch(() => json({ calendars: {} }));
  await assert.rejects(provider(empty.fetch, { config }).freeBusy(range), isProviderError("unavailable"));
  await assert.rejects(provider(empty.fetch).freeBusy({ timeMin: "soon", timeMax: range.timeMax }), isProviderError("rejected"));
});

test("createEvent inserts with a Meet request, conferenceDataVersion=1 and sendUpdates=all", async () => {
  const google = fakeFetch((url, init) => json({ ...JSON.parse(init.body), status: "confirmed", hangoutLink: meetLink }));
  const result = await provider(google.fetch).createEvent(eventInput);
  assert.deepEqual(result, { eventId, meetUrl: meetLink });

  const [call] = google.apiCalls();
  assert.equal(call.method, "POST");
  assert.equal(call.url, `${eventsUrl}?conferenceDataVersion=1&sendUpdates=all`);
  const url = new URL(call.url);
  assert.equal(url.origin + url.pathname, "https://www.googleapis.com/calendar/v3/calendars/primary/events");
  assert.deepEqual(Object.fromEntries(url.searchParams), { conferenceDataVersion: "1", sendUpdates: "all" });
  assert.deepEqual(JSON.parse(call.body), {
    id: eventId,
    summary: "Tymo demo · Example Courts",
    description: "Business: Example Courts\nManage: https://tymo.example.test/meeting/token",
    start: { dateTime: "2026-12-08T20:00:00.000Z", timeZone: "America/Chicago" },
    end: { dateTime: "2026-12-08T20:30:00.000Z", timeZone: "America/Chicago" },
    attendees: [{ email: "guest@example.test", displayName: "Avery Example" }],
    conferenceData: { createRequest: { requestId: eventId, conferenceSolutionKey: { type: "hangoutsMeet" } } },
  });
});

test("createEvent encodes the calendar id and defaults the zone to the host's", async () => {
  const config = { ...baseConfig, google: { ...baseConfig.google, calendarId: "calls@example.test" } };
  const google = fakeFetch(() => json({ id: eventId, hangoutLink: meetLink }));
  await provider(google.fetch, { config }).createEvent({ ...eventInput, timeZone: undefined, attendee: { email: "guest@example.test" } });
  const [call] = google.apiCalls();
  assert.equal(call.url, `${googleCalendarBase}/calendars/calls%40example.test/events?conferenceDataVersion=1&sendUpdates=all`);
  const body = JSON.parse(call.body);
  assert.equal(body.start.timeZone, "America/Chicago");
  assert.deepEqual(body.attendees, [{ email: "guest@example.test" }]);
});

test("createEvent is idempotent: a 409 reads the existing event", async () => {
  const google = fakeFetch((url, init) =>
    init.method === "POST"
      ? googleError(409, "duplicate")
      : json({ id: eventId, status: "confirmed", conferenceData: { entryPoints: [{ entryPointType: "video", type: "video", uri: meetLink }] } }),
  );
  assert.deepEqual(await provider(google.fetch).createEvent(eventInput), { eventId, meetUrl: meetLink });
  const [insert, read] = google.apiCalls();
  assert.equal(insert.method, "POST");
  assert.equal(read.method, "GET");
  assert.equal(read.url, `${eventsUrl}/${eventId}`);
  assert.equal(read.body, undefined);
  assert.equal(read.headers.authorization, "Bearer token-1");
});

test("createEvent reads once more while the Meet link is pending, then gives up with null", async () => {
  const pending = { id: eventId, conferenceData: { createRequest: { requestId: eventId, status: { statusCode: "pending" } } } };
  const ready = { id: eventId, hangoutLink: meetLink };

  const delays = [];
  const once = fakeFetch((url, init) => (init.method === "POST" ? json(pending) : json(ready)));
  assert.deepEqual(await provider(once.fetch, { delays }).createEvent(eventInput), { eventId, meetUrl: meetLink });
  assert.deepEqual(once.apiCalls().map((c) => `${c.method} ${c.url}`), [
    `POST ${eventsUrl}?conferenceDataVersion=1&sendUpdates=all`,
    `GET ${eventsUrl}/${eventId}`,
  ]);
  assert.equal(delays.length, 1);

  const stuck = fakeFetch(() => json(pending));
  assert.deepEqual(await provider(stuck.fetch).createEvent(eventInput), { eventId, meetUrl: null });
  assert.equal(stuck.apiCalls().length, 2, "only one extra read");

  // Not pending and no link (a failed conference): no extra read.
  const failed = fakeFetch(() => json({ id: eventId, conferenceData: { createRequest: { status: { statusCode: "failure" } } } }));
  assert.deepEqual(await provider(failed.fetch).createEvent(eventInput), { eventId, meetUrl: null });
  assert.equal(failed.apiCalls().length, 1);
});

test("createEvent refuses an id that is not a uuid before calling Google", async () => {
  const google = fakeFetch();
  await assert.rejects(provider(google.fetch).createEvent({ ...eventInput, id: "not a uuid!" }), isProviderError("rejected"));
  await assert.rejects(provider(google.fetch).createEvent({ ...eventInput, startsAt: "later" }), isProviderError("rejected"));
  assert.equal(google.calls.length, 0);
  assert.equal(googleEventId(requestId), eventId);
  assert.equal(googleEventId(requestId.toUpperCase()), eventId);
  assert.throws(() => googleEventId("xyz"), MeetingProviderError);
});

test("moveEvent patches the times with sendUpdates=all", async () => {
  const google = fakeFetch(() => json({ id: eventId, hangoutLink: meetLink }));
  const result = await provider(google.fetch).moveEvent({
    eventId,
    startsAt: "2026-12-09T15:00:00Z",
    endsAt: "2026-12-09T15:30:00Z",
  });
  assert.deepEqual(result, { meetUrl: meetLink });
  const [call] = google.apiCalls();
  assert.equal(call.method, "PATCH");
  assert.equal(call.url, `${eventsUrl}/${eventId}?sendUpdates=all`);
  assert.deepEqual(JSON.parse(call.body), {
    start: { dateTime: "2026-12-09T15:00:00.000Z", timeZone: "America/Chicago" },
    end: { dateTime: "2026-12-09T15:30:00.000Z", timeZone: "America/Chicago" },
  });
});

test("cancelEvent deletes with sendUpdates=all and treats 404 and 410 as done", async () => {
  for (const response of [() => new Response(null, { status: 204 }), () => googleError(404, "notFound"), () => googleError(410, "deleted")]) {
    const google = fakeFetch(response);
    assert.equal(await provider(google.fetch).cancelEvent({ eventId }), undefined);
    const [call] = google.apiCalls();
    assert.equal(call.method, "DELETE");
    assert.equal(call.url, `${eventsUrl}/${eventId}?sendUpdates=all`);
    assert.equal(call.body, undefined);
    assert.equal(call.headers["content-type"], undefined);
  }
  await assert.rejects(provider(fakeFetch(() => googleError(500, "backendError")).fetch).cancelEvent({ eventId }), isProviderError("unavailable", 500));
  await assert.rejects(provider(fakeFetch(() => googleError(400, "invalid")).fetch).cancelEvent({ eventId }), isProviderError("rejected", 400));
});

test("maps failures to unavailable (network, timeout, auth, rate limit, 5xx) or rejected (other 4xx)", async () => {
  const cases = [
    [() => googleError(500, "backendError"), "unavailable", 500],
    [() => googleError(502, "badGateway"), "unavailable", 502],
    [() => googleError(503, "backendError"), "unavailable", 503],
    [() => googleError(401, "authError"), "unavailable", 401],
    [() => googleError(403, "forbiddenForServiceAccounts"), "unavailable", 403],
    [() => googleError(429, "rateLimitExceeded"), "unavailable", 429],
    [() => googleError(400, "invalid"), "rejected", 400],
    [() => googleError(404, "notFound"), "rejected", 404],
    [() => googleError(412, "conditionNotMet"), "rejected", 412],
    [() => new Response("not json", { status: 418 }), "rejected", 418],
    [() => new Response("{not json", { status: 200 }), "unavailable", undefined],
    [() => { throw new TypeError("fetch failed"); }, "unavailable", null],
    [() => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }, "unavailable", null],
  ];
  for (const [respond, code, status] of cases) {
    for (const action of [
      (p) => p.freeBusy({ timeMin: "2026-12-07T06:00:00Z", timeMax: "2026-12-08T06:00:00Z" }),
      (p) => p.createEvent(eventInput),
      (p) => p.moveEvent({ eventId, startsAt: eventInput.startsAt, endsAt: eventInput.endsAt }),
    ]) {
      await assert.rejects(action(provider(fakeFetch(respond).fetch)), isProviderError(code, status));
    }
  }
});

test("a network error keeps its cause; Google's reason, not its message, is reported", async () => {
  const cause = new TypeError("fetch failed");
  await assert.rejects(
    provider(fakeFetch(() => { throw cause; }).fetch).createEvent(eventInput),
    (error) => error instanceof MeetingProviderError && error.cause === cause && /did not answer/.test(error.message),
  );
  await assert.rejects(provider(fakeFetch(() => googleError(400, "invalid")).fetch).createEvent(eventInput), (error) => {
    assert.equal(error.message, "Google event insert failed with 400 (invalid).");
    return true;
  });
});

test("a 401 drops the cached token so the next call signs in again", async () => {
  let first = true;
  const google = fakeFetch(() => {
    if (first) {
      first = false;
      return googleError(401, "authError");
    }
    return json({ calendars: { primary: { busy: [] } } });
  });
  const meetings = provider(google.fetch);
  const range = { timeMin: "2026-12-07T06:00:00Z", timeMax: "2026-12-08T06:00:00Z" };
  await assert.rejects(meetings.freeBusy(range), isProviderError("unavailable", 401));
  assert.deepEqual(await meetings.freeBusy(range), []);
  assert.equal(google.tokenCalls().length, 2);
  assert.equal(google.apiCalls().at(-1).headers.authorization, "Bearer token-2");
});

test("meetUrlOf prefers hangoutLink, then the video entry point", () => {
  assert.equal(meetUrlOf({ hangoutLink: meetLink, conferenceData: { entryPoints: [{ type: "video", uri: "x" }] } }), meetLink);
  assert.equal(
    meetUrlOf({ conferenceData: { entryPoints: [{ type: "phone", uri: "tel:+1-555-0100" }, { type: "video", uri: meetLink }] } }),
    meetLink,
  );
  assert.equal(meetUrlOf({ conferenceData: { entryPoints: [{ type: "phone", uri: "tel:+1-555-0100" }] } }), null);
  assert.equal(meetUrlOf(null), null);
});

test("createMeetingProvider returns the fake for provider=fake and never touches the network", async () => {
  const fetch = () => assert.fail("the fake makes no requests");
  const meetings = createMeetingProvider({ ...baseConfig, provider: "fake", google: null }, { fetch });
  const created = await meetings.createEvent(eventInput);
  assert.deepEqual(created, { eventId, meetUrl: "https://meet.google.com/fak-emee-tng" });
  assert.throws(() => createMeetingProvider({ ...baseConfig, provider: "outlook" }), TypeError);
  assert.throws(() => createMeetingProvider(null), TypeError);
});

// The fake provider.

const fakeConfig = { ...baseConfig, provider: "fake", google: null };
const week = { timeMin: "2026-12-07T06:00:00.000Z", timeMax: "2026-12-14T06:00:00.000Z" };

test("fake: a fixed weekday busy pattern in the host zone, weekends free", async () => {
  const busy = await createFakeMeetingProvider(fakeConfig).freeBusy(week);
  assert.deepEqual(busy, [
    { start: "2026-12-07T16:00:00.000Z", end: "2026-12-07T17:00:00.000Z" }, // Mon 10:00-11:00 CST
    { start: "2026-12-08T19:00:00.000Z", end: "2026-12-08T20:30:00.000Z" }, // Tue 13:00-14:30
    { start: "2026-12-09T15:00:00.000Z", end: "2026-12-09T15:30:00.000Z" }, // Wed 09:00-09:30
    { start: "2026-12-09T21:30:00.000Z", end: "2026-12-09T22:30:00.000Z" }, // Wed 15:30-16:30
    { start: "2026-12-10T17:30:00.000Z", end: "2026-12-10T18:30:00.000Z" }, // Thu 11:30-12:30
    { start: "2026-12-11T20:00:00.000Z", end: "2026-12-11T23:00:00.000Z" }, // Fri 14:00-17:00
  ]);
  assert.deepEqual(fakeBusyPattern[6], []);
  assert.deepEqual(fakeBusyPattern[7], []);
  // Deterministic: a second instance answers the same.
  assert.deepEqual(await createFakeMeetingProvider(fakeConfig).freeBusy(week), busy);
  // Follows DST: Monday 10:00 Central is 15:00Z in the summer.
  const summer = await createFakeMeetingProvider(fakeConfig).freeBusy({ timeMin: "2026-07-06T05:00:00Z", timeMax: "2026-07-07T05:00:00Z" });
  assert.deepEqual(summer, [{ start: "2026-07-06T15:00:00.000Z", end: "2026-07-06T16:00:00.000Z" }]);
});

test("fake: freeBusy clips to the range and rejects a backwards range", async () => {
  const fake = createFakeMeetingProvider(fakeConfig);
  assert.deepEqual(await fake.freeBusy({ timeMin: "2026-12-07T16:30:00Z", timeMax: "2026-12-07T19:00:00Z" }), [
    { start: "2026-12-07T16:00:00.000Z", end: "2026-12-07T17:00:00.000Z" },
  ]);
  assert.deepEqual(await fake.freeBusy({ timeMin: "2026-12-07T17:00:00Z", timeMax: "2026-12-07T19:00:00Z" }), []);
  await assert.rejects(fake.freeBusy({ timeMin: "2026-12-08T00:00:00Z", timeMax: "2026-12-07T00:00:00Z" }), isProviderError("rejected"));
  await assert.rejects(fake.freeBusy({ timeMin: "x", timeMax: "2026-12-07T00:00:00Z" }), isProviderError("rejected"));
});

test("fake: createEvent adds busy time, is idempotent, and move and cancel update it", async () => {
  const fake = createFakeMeetingProvider(fakeConfig);
  const range = { timeMin: "2026-12-12T06:00:00Z", timeMax: "2026-12-13T06:00:00Z" }; // Saturday: no pattern
  const saturday = { ...eventInput, startsAt: "2026-12-12T16:00:00.000Z", endsAt: "2026-12-12T16:30:00.000Z" };

  assert.deepEqual(await fake.createEvent(saturday), { eventId, meetUrl: fakeMeetUrl });
  assert.deepEqual(await fake.createEvent({ ...saturday, startsAt: "2026-12-12T18:00:00Z" }), { eventId, meetUrl: fakeMeetUrl });
  assert.deepEqual(await fake.freeBusy(range), [{ start: "2026-12-12T16:00:00.000Z", end: "2026-12-12T16:30:00.000Z" }]);

  assert.deepEqual(await fake.moveEvent({ eventId, startsAt: "2026-12-12T17:00:00Z", endsAt: "2026-12-12T17:30:00Z" }), { meetUrl: fakeMeetUrl });
  assert.deepEqual(await fake.freeBusy(range), [{ start: "2026-12-12T17:00:00.000Z", end: "2026-12-12T17:30:00.000Z" }]);

  assert.equal(await fake.cancelEvent({ eventId }), undefined);
  assert.deepEqual(await fake.freeBusy(range), []);
  assert.equal(await fake.cancelEvent({ eventId }), undefined, "cancelling twice is fine, like Google's 404/410");
  await assert.rejects(fake.moveEvent({ eventId, startsAt: saturday.startsAt, endsAt: saturday.endsAt }), isProviderError("rejected", 404));
  await assert.rejects(fake.createEvent({ ...saturday, id: "nope" }), isProviderError("rejected"));
  await assert.rejects(fake.createEvent({ ...saturday, id: requestId.replace("3f", "4f"), endsAt: saturday.startsAt }), isProviderError("rejected"));
});

test("fake: its busy pattern feeds generateSlots like Google's would", async () => {
  const config = {
    ...fakeConfig,
    hours: { 1: [["09:00", "17:00"]], 2: [], 3: [], 4: [], 5: [], 6: [], 7: [] },
  };
  const fake = createFakeMeetingProvider(config);
  await fake.createEvent({ ...eventInput, startsAt: "2026-12-07T21:00:00Z", endsAt: "2026-12-07T21:30:00Z" }); // Mon 3:00 PM
  const busy = await fake.freeBusy({ timeMin: "2026-12-07T06:00:00Z", timeMax: "2026-12-08T06:00:00Z" });
  const [monday] = generateSlots({ config, from: "2026-12-07", days: 1, now: new Date("2026-12-04T12:00:00Z"), busy }).days;
  // 9:00 open; 9:30-11:00 blocked by the 10-11 meeting and buffer; 14:30-15:30 blocked around the 3:00 PM booking.
  assert.equal(monday.slots.length, 16 - 4 - 3);
  assert.ok(!monday.slots.includes("2026-12-07T21:00:00.000Z"));
});
