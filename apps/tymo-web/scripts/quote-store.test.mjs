import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import {
  columns, createMemoryMeetingStore, intakeInsert, intakeValues, meetingFromRow, meetingHold, meetingValues, openQuoteStore, schema,
} from "./quote-store.mjs";

const intake = {
  id: "3f9c1a2b-7d4e-4c8f-a1b2-c3d4e5f60718",
  kind: "company_intake",
  business: "Example Fieldhouse",
  name: "Avery Tester",
  email: "avery@example.test",
  website: "example.test/book",
  offerings: "Two turf fields",
  bookingWorkflow: "Email, then a call",
  availability: null,
  pricingAndPolicies: "Half up front",
  demoPriorities: "",
};

test("lists and gets every column of the row contract, in order", () => {
  assert.equal(columns, [
    "id", "created_at", "kind", "name", "business", "business_type", "email", "phone", "message",
    "website", "offerings", "booking_workflow", "availability", "pricing_and_policies", "demo_priorities",
    "email_status", "email_detail", "email_to", "email_at",
    "meeting_starts_at", "meeting_ends_at", "meeting_time_zone", "meeting_status", "google_event_id", "meet_url",
  ].join(", "));
  assert.ok(!columns.includes("manage_token_hash"), "the manage token's hash is never listed");
});

test("extends the quote table additively, and only ever widens", () => {
  for (const statement of [
    "ADD COLUMN IF NOT EXISTS kind varchar(30) NOT NULL DEFAULT 'quote'",
    "ADD COLUMN IF NOT EXISTS website varchar(300)",
    "ADD COLUMN IF NOT EXISTS offerings varchar(4000)",
    "ADD COLUMN IF NOT EXISTS booking_workflow varchar(4000)",
    "ADD COLUMN IF NOT EXISTS availability varchar(3000)",
    "ADD COLUMN IF NOT EXISTS pricing_and_policies varchar(3000)",
    "ADD COLUMN IF NOT EXISTS demo_priorities varchar(3000)",
    "ADD COLUMN IF NOT EXISTS email_status varchar(20)",
    "ADD COLUMN IF NOT EXISTS meeting_starts_at timestamptz",
    "ADD COLUMN IF NOT EXISTS meeting_ends_at timestamptz",
    "ADD COLUMN IF NOT EXISTS meeting_time_zone varchar(64)",
    "ADD COLUMN IF NOT EXISTS meeting_status varchar(20)",
    "ADD COLUMN IF NOT EXISTS google_event_id varchar(1024)",
    "ADD COLUMN IF NOT EXISTS meet_url varchar(300)",
    "ADD COLUMN IF NOT EXISTS manage_token_hash char(64)",
    "CREATE UNIQUE INDEX IF NOT EXISTS tymo_meeting_slot_taken\n    ON public.tymo_quote_requests (meeting_starts_at) WHERE meeting_status IN ('holding','booked');",
    "CREATE UNIQUE INDEX IF NOT EXISTS tymo_meeting_token\n    ON public.tymo_quote_requests (manage_token_hash) WHERE manage_token_hash IS NOT NULL;",
  ]) {
    assert.ok(schema.includes(statement), statement);
  }
  assert.match(schema, /IF business_length < 160 THEN\s+ALTER TABLE public\.tymo_quote_requests ALTER COLUMN business TYPE varchar\(160\);/);
  assert.match(schema, /IF name_length < 120 THEN\s+ALTER TABLE public\.tymo_quote_requests ALTER COLUMN name TYPE varchar\(120\);/);
  assert.match(schema, /IF business_type_nullable = 'NO' THEN\s+ALTER TABLE public\.tymo_quote_requests ALTER COLUMN business_type DROP NOT NULL;/);
  assert.doesNotMatch(schema, /DROP (?:TABLE|COLUMN|INDEX)|RENAME|SET NOT NULL/i);
});

test("maps a validated intake to the insert's parameters, blank optional answers as null", () => {
  assert.match(intakeInsert, /VALUES \(\$1, 'company_intake', \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, \$10\)\s+ON CONFLICT \(id\) DO NOTHING$/);
  assert.deepEqual(intakeValues(intake), [
    intake.id, "Avery Tester", "Example Fieldhouse", "avery@example.test", "example.test/book",
    "Two turf fields", "Email, then a call", null, "Half up front", null,
  ]);
  const [generated, ...rest] = intakeValues({ ...intake, id: null, website: "" });
  assert.match(generated, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  assert.equal(rest[3], null);
});

test("prepares the schema once under the advisory lock, saves intakes once per id and reads full rows", async (t) => {
  const log = [];
  let rowCount = 1;
  const client = {
    query: async (text) => { log.push(text); return {}; },
    release: (error) => { log.push(error ? "RELEASE (discarded)" : "RELEASE"); },
  };
  t.mock.method(pg.Pool.prototype, "connect", async () => client);
  t.mock.method(pg.Pool.prototype, "query", async (text, values) => {
    log.push({ text, values });
    return { rowCount, rows: [{ id: intake.id, kind: "company_intake" }] };
  });
  const store = openQuoteStore("postgres://tester@127.0.0.1:1/example");
  t.after(() => store.close());

  assert.equal(await store.saveIntake(intake), true);
  rowCount = 0;
  assert.equal(await store.saveIntake(intake), false, "a retried form saves nothing new");
  assert.deepEqual(log.slice(0, 5), [
    "BEGIN", "SELECT pg_advisory_xact_lock(hashtext('tymo:quote-schema'))", schema, "COMMIT", "RELEASE",
  ]);
  assert.deepEqual(log[5], { text: intakeInsert, values: intakeValues(intake) });
  assert.equal(log.filter((entry) => entry === schema).length, 1, "the schema runs once per process");

  await store.save({ id: intake.id, name: "Avery Tester", business: "Example Rink", businessType: "Sports facility", email: "avery@example.test", phone: null, message: null });
  assert.match(log.at(-1).text, /\(id, kind, name, business, business_type, email, phone, message\)\s+VALUES \(\$1, 'quote', /);

  assert.deepEqual(await store.list(5), [{ id: intake.id, kind: "company_intake" }]);
  assert.deepEqual(log.at(-1), {
    text: `SELECT ${columns} FROM public.tymo_quote_requests ORDER BY created_at DESC, id DESC LIMIT $1`, values: [5],
  });
  await store.get(intake.id);
  assert.deepEqual(log.at(-1), { text: `SELECT ${columns} FROM public.tymo_quote_requests WHERE id = $1`, values: [intake.id] });
});

const meeting = {
  id: intake.id,
  name: "Avery Tester",
  business: "Example Fieldhouse",
  email: "avery@example.test",
  website: "",
  offerings: "Two turf fields",
  bookingWorkflow: null,
  availability: null,
  pricingAndPolicies: null,
  demoPriorities: "Deposits",
  startsAt: "2026-12-07T15:00:00.000Z",
  endsAt: "2026-12-07T15:30:00.000Z",
  timeZone: "America/New_York",
  tokenHash: "a".repeat(64),
};

test("holds, confirms, fails, finds, moves and cancels meetings, with the slot index as referee", async (t) => {
  const log = [];
  let next = { rowCount: 1, rows: [] };
  t.mock.method(pg.Pool.prototype, "connect", async () => ({ query: async () => ({}), release: () => {} }));
  t.mock.method(pg.Pool.prototype, "query", async (text, values) => {
    log.push({ text, values });
    // The stale-hold sweep before every hold always succeeds.
    if (/created_at < now\(\)/.test(text)) return { rowCount: 0, rows: [] };
    if (next instanceof Error) throw next;
    return next;
  });
  const store = openQuoteStore("postgres://tester@127.0.0.1:1/example");
  t.after(() => store.close());
  const slotTaken = Object.assign(new Error("duplicate key"), { code: "23505", constraint: "tymo_meeting_slot_taken" });

  assert.equal(await store.holdMeeting(meeting), true);
  assert.match(log.at(-2).text, /SET meeting_status = 'failed'\s+WHERE meeting_status = 'holding' AND created_at < now\(\) - interval '5 minutes'/);
  assert.deepEqual(log.at(-1), { text: meetingHold, values: meetingValues(meeting) });
  assert.deepEqual(meetingValues(meeting).slice(4, 10), [null, "Two turf fields", null, null, null, "Deposits"]);
  assert.match(meetingHold, /VALUES \(\$1, 'demo_meeting', [^)]*'holding', \$14\)/);
  assert.match(meetingHold, /WHERE tymo_quote_requests\.kind = 'demo_meeting' AND tymo_quote_requests\.meeting_status = 'failed'$/);
  next = { rowCount: 0, rows: [] };
  assert.equal(await store.holdMeeting(meeting), false, "the id belongs to a live row");
  next = slotTaken;
  assert.equal(await store.holdMeeting(meeting), false, "someone holds the slot");
  next = Object.assign(new Error("other"), { code: "23505", constraint: "tymo_quote_requests_pkey" });
  await assert.rejects(store.holdMeeting(meeting), /other/);

  next = { rowCount: 1, rows: [] };
  assert.equal(await store.confirmMeeting(meeting.id, { eventId: "abc123", meetUrl: null }), true);
  assert.deepEqual(log.at(-1).values, [meeting.id, "abc123", null]);
  assert.match(log.at(-1).text, /meeting_status IN \('holding', 'booked'\)/);
  await store.failMeeting(meeting.id);
  assert.match(log.at(-1).text, /SET meeting_status = 'failed'\s+WHERE id = \$1 AND kind = 'demo_meeting' AND meeting_status = 'holding'/);
  assert.equal(await store.cancelMeeting(meeting.tokenHash), true);
  assert.match(log.at(-1).text, /SET meeting_status = 'cancelled'\s+WHERE manage_token_hash = \$1 AND kind = 'demo_meeting' AND meeting_status = 'booked'/);
  assert.equal(await store.moveMeeting(meeting.tokenHash, { startsAt: "2026-12-08T15:00:00.000Z", endsAt: "2026-12-08T15:30:00.000Z" }), true);
  next = slotTaken;
  assert.equal(await store.moveMeeting(meeting.tokenHash, { startsAt: meeting.startsAt, endsAt: meeting.endsAt }), false);

  const row = {
    id: meeting.id, created_at: new Date("2026-12-05T12:00:00Z"), kind: "demo_meeting", name: "Avery Tester", business: "Example Fieldhouse",
    email: "avery@example.test", website: null, offerings: "Two turf fields", booking_workflow: null, availability: null,
    pricing_and_policies: null, demo_priorities: "Deposits", meeting_starts_at: new Date(meeting.startsAt),
    meeting_ends_at: new Date(meeting.endsAt), meeting_time_zone: "America/New_York", meeting_status: "booked",
    google_event_id: "abc123", meet_url: "https://meet.google.com/abc-defg-hij",
  };
  next = { rowCount: 1, rows: [row] };
  const found = await store.meetingByTokenHash(meeting.tokenHash);
  assert.deepEqual(found, meetingFromRow(row));
  assert.equal(found.startsAt, meeting.startsAt);
  assert.equal(found.status, "booked");
  assert.ok(!log.at(-1).text.includes("manage_token_hash,"), "reads never select the hash");
  assert.deepEqual(await store.meetingById(meeting.id), found);
  next = { rowCount: 0, rows: [] };
  assert.equal(await store.meetingById(meeting.id), null);

  next = { rowCount: 1, rows: [{ meeting_starts_at: new Date(meeting.startsAt), meeting_ends_at: new Date(meeting.endsAt), meeting_status: "holding" }] };
  assert.deepEqual(await store.meetingsBetween("2026-12-07T00:00:00.000Z", "2026-12-08T00:00:00.000Z"), [
    { startsAt: meeting.startsAt, endsAt: meeting.endsAt, status: "holding" },
  ]);
  assert.deepEqual(log.at(-1).values, ["2026-12-07T00:00:00.000Z", "2026-12-08T00:00:00.000Z"]);
  assert.match(log.at(-1).text, /meeting_status = 'holding' AND created_at >= now\(\) - interval '5 minutes'/);
});

test("the memory meeting store frees stale holds and never returns the token hash", async () => {
  let now = Date.parse("2026-12-07T12:00:00Z");
  const store = createMemoryMeetingStore({ now: () => new Date(now) });
  assert.equal(await store.holdMeeting(meeting), true);
  assert.deepEqual(await store.meetingsBetween("2026-12-07T00:00:00Z", "2026-12-08T00:00:00Z"), [
    { startsAt: meeting.startsAt, endsAt: meeting.endsAt, status: "holding" },
  ]);
  const other = { ...meeting, id: "9a1b2c3d-4e5f-4061-8a7b-6c5d4e3f2a1b", tokenHash: "b".repeat(64) };
  assert.equal(await store.holdMeeting(other), false);
  now += 5 * 60_000;
  assert.deepEqual(await store.meetingsBetween("2026-12-07T00:00:00Z", "2026-12-08T00:00:00Z"), [], "a stale hold is free");
  assert.equal(await store.confirmMeeting(meeting.id, { eventId: "abc", meetUrl: null }), false);
  assert.equal(await store.holdMeeting(other), true);
  assert.equal(await store.confirmMeeting(other.id, { eventId: "abc", meetUrl: null }), true);
  const found = await store.meetingByTokenHash(other.tokenHash);
  assert.equal(found.status, "booked");
  assert.equal(found.website, null);
  assert.ok(!("tokenHash" in found));
  assert.equal(await store.moveMeeting(other.tokenHash, { startsAt: "2026-12-07T16:00:00.000Z", endsAt: "2026-12-07T16:30:00.000Z" }), true);
  assert.equal(await store.cancelMeeting(other.tokenHash), true);
  assert.equal(await store.cancelMeeting(other.tokenHash), false);
  assert.equal(await store.meetingByTokenHash("c".repeat(64)), null);
});
