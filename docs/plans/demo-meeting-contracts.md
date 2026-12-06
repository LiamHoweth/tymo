# Demo meeting scheduler: frozen contracts

Every agent builds against this file, and the plan is in [`demo-meeting-scheduler.md`](demo-meeting-scheduler.md). Don't change a contract on your own. If you must, say so in your final report. Everything lives in `apps/tymo-web/`. `luxon` is already installed there. Tests use `node --test`, and you run them with `npm test -w @tymo/tymo-web`. The repo is public, so no real names, emails or keys go in source, tests or fixtures.

## 1. Config: `scripts/meeting-config.mjs` (agent A)

`meetingConfigFromEnv(env = process.env)` returns `MeetingConfig | null`, and throws `MeetingConfigError` when a value is invalid.

- If `TYMO_MEETING_PROVIDER` is unset, the result is `fake` when `NODE_ENV !== "production"` and `RAILWAY_ENVIRONMENT_ID` is unset (local dev and tests). Otherwise it is `null`, and scheduling is unavailable (503).
- `fake` with `NODE_ENV=production` throws.
- `google` without `GOOGLE_SA_CLIENT_EMAIL`, `GOOGLE_SA_PRIVATE_KEY` or `TYMO_MEETING_HOST_EMAIL` throws. In the private key, convert `\n` escapes back to newlines.

```js
{
  provider: "google" | "fake",
  timeZone: "America/Chicago",          // TYMO_MEETING_TIME_ZONE, IANA, validated with Luxon
  hours: { 1: [["09:00","17:00"]], ..., 5: [...], 6: [], 7: [] }, // Luxon weekday 1=Mon; TYMO_MEETING_HOURS "mon-fri 09:00-17:00" (comma-separated groups allowed: "mon-thu 09:00-17:00, fri 09:00-12:00")
  minutes: 30,        // TYMO_MEETING_MINUTES
  bufferMinutes: 15,  // TYMO_MEETING_BUFFER
  maxPerDay: 6,       // TYMO_MEETING_MAX_PER_DAY
  noticeHours: 12,    // TYMO_MEETING_NOTICE_HOURS
  windowDays: 30,     // TYMO_MEETING_WINDOW_DAYS
  hostName: string | null,  // TYMO_MEETING_HOST_NAME, display only
  google: { clientEmail, privateKey, hostEmail, calendarId } | null, // calendarId = TYMO_MEETING_CALENDAR_ID ?? "primary"
}
```

## 2. Slots: `scripts/meeting-slots.mjs` (agent A)

These are pure functions. All instants are ISO UTC strings like `"2026-12-07T15:00:00.000Z"`. Days are `YYYY-MM-DD` dates in `config.timeZone`.

- `slotWindow(config, now)` returns `{ firstDate, lastDate }`. The first date is today in the host zone. The last date is `firstDate + windowDays - 1`.
- `generateSlots({ config, from, days, now, busy, bookedPerDay })` returns `{ timeZone, minutes, firstDate, lastDate, days: [{ date, slots: [iso...] }] }`.
  - `from` is a date and `days` is between 1 and 42. The result is clipped to the window, and every day in range is returned, even when its `slots` is empty.
  - Slots start at each working-hours range start and step by `minutes`. A slot must end by the range end.
  - A slot is open when all of these hold:
    - it starts at or after `now + noticeHours`;
    - `[start - buffer, end + buffer)` overlaps no `busy` interval (`[{ start, end }]` in ISO);
    - `bookedPerDay[date]` is below `maxPerDay`.
  - It must be safe across DST changes, so build the times with Luxon in the host zone.
- `isOpenSlot(result, iso)` returns a boolean.
- `slotEnd(config, iso)` returns the ISO end time.

## 3. Provider: `scripts/meeting-google.mjs`, `scripts/meeting-fake.mjs` (agent A)

`createMeetingProvider(config, { fetch = globalThis.fetch, now = () => new Date() } = {})` lives in `meeting-google.mjs`. It returns the Google or the fake provider, depending on `config.provider`. Both have the same shape:

```js
{
  freeBusy({ timeMin, timeMax }) -> Promise<[{ start, end }]>,
  createEvent({ id, startsAt, endsAt, timeZone, summary, description, attendee: { email, name } })
    -> Promise<{ eventId, meetUrl }>,
  moveEvent({ eventId, startsAt, endsAt }) -> Promise<{ meetUrl }>,
  cancelEvent({ eventId }) -> Promise<void>,
}
```

- **Errors:** both throw `MeetingProviderError` (exported from `meeting-google.mjs`) with `code` set to `"unavailable"` (network, 5xx, auth) or `"rejected"` (4xx except 409).
- **Google auth:** sign an RS256 JWT with `node:crypto` (`iss` = client email, `sub` = host email, scopes `https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy`). Exchange it at `https://oauth2.googleapis.com/token`, and cache the token until 60 seconds before it expires.
- **Free/busy:** `POST https://www.googleapis.com/calendar/v3/freeBusy` with `items: [{ id: calendarId }]`.
- **Create:** `POST .../calendars/{calendarId}/events?conferenceDataVersion=1&sendUpdates=all`.
  - `id` is the request uuid with its dashes removed. That makes it idempotent: on a 409, `GET` the event and return it.
  - `conferenceData.createRequest = { requestId: id, conferenceSolutionKey: { type: "hangoutsMeet" } }`.
  - `meetUrl` is `hangoutLink`. If it's missing, check `conferenceData.entryPoints[type=video].uri`. If the conference status is pending, `GET` once more.
- **Move:** `PATCH ...?sendUpdates=all`.
- **Cancel:** `DELETE ...?sendUpdates=all`. Treat 404 and 410 as success.
- **Fake:** in memory, no network. It returns busy intervals for a small fixed pattern so the calendar looks real, and `meetUrl` is `https://meet.google.com/fak-emee-tng`. `createEvent` also adds the slot to its own busy list.

## 4. Store additions: `scripts/quote-store.mjs` (agent B)

Additive SQL appended to `schema`:

```sql
ALTER TABLE public.tymo_quote_requests
  ADD COLUMN IF NOT EXISTS meeting_starts_at timestamptz,
  ADD COLUMN IF NOT EXISTS meeting_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS meeting_time_zone varchar(64),
  ADD COLUMN IF NOT EXISTS meeting_status varchar(20),
  ADD COLUMN IF NOT EXISTS google_event_id varchar(1024),
  ADD COLUMN IF NOT EXISTS meet_url varchar(300),
  ADD COLUMN IF NOT EXISTS manage_token_hash char(64);
CREATE UNIQUE INDEX IF NOT EXISTS tymo_meeting_slot_taken
  ON public.tymo_quote_requests (meeting_starts_at) WHERE meeting_status IN ('holding','booked');
CREATE UNIQUE INDEX IF NOT EXISTS tymo_meeting_token
  ON public.tymo_quote_requests (manage_token_hash) WHERE manage_token_hash IS NOT NULL;
```

- `kind = 'demo_meeting'`. `meeting_status` is one of `holding | booked | cancelled | failed`.
- The new store methods are `holdMeeting`, `confirmMeeting`, `failMeeting`, `meetingByTokenHash`, `cancelMeeting`, `moveMeeting` and `meetingsBetween(fromIso, toIso)`. B defines the exact signatures.
  - `holdMeeting` returns `false` on a unique violation of the slot index.
  - `moveMeeting` returns `false` if the new slot is taken.
- `createMemoryMeetingStore()` implements the same meeting methods in memory. `serve.mjs` uses it when the provider is `fake` and there's no `TYMO_LEADS_DATABASE_URL`, so local dev can be clicked through end to end.

## 5. HTTP: `scripts/meeting-http.mjs` (agent B). The browser contract (agent C)

- **`GET /api/meetings/slots?from=YYYY-MM-DD&days=N`** (N is 1 to 42; defaults are today and 35).
  - 200: `{ ok: true, timeZone, minutes, hostName, firstDate, lastDate, days: [{ date, slots: [iso] }] }`.
  - Busy times are Google's plus our own `holding` and `booked` rows, and there's a 60-second in-memory cache per range.
  - 503: `{ ok: false, code: "unavailable", message }`.
- **`POST /api/meetings`** takes a urlencoded or multipart body, with the same origin, honeypot and body-limit rules as `/api/intake`. The rate limit is 5 per 10 minutes per client.
  - Fields:
    - `name`, `email`, `business`: required, with the same rules as the intake.
    - `website`: optional.
    - `offerings`: required, 4000 characters max.
    - `booking_workflow`, `availability`, `pricing_and_policies`, `demo_priorities`: optional.
    - `slot_start`: an ISO instant, which must be an open slot.
    - `time_zone`: the visitor's IANA zone, display only. It's optional and defaults to the host zone.
    - `_gotcha` and `_request_id` (uuid v4).
  - 201: `{ ok: true, meeting: { startsAt, endsAt, timeZone, meetUrl, manageUrl } }`. `manageUrl` is `/meeting/<token>`, where the token is 43 base64url characters and only its SHA-256 is stored.
  - 409: `{ ok: false, code: "slot_taken", message: "That time was just booked. Pick another." }`.
  - 400: `{ ok: false, code: "invalid", message }`. 429 and 503 work as they do on the intake.
  - A native post gets a 303 to `manageUrl + "?booked=1"`, or on failure to `/company-intake.html?meeting=taken|error#book`.
  - The same `_request_id` replayed returns the same booking (it's idempotent).
- **`GET /api/meetings/<token>`**:
  - 200: `{ ok: true, meeting: { startsAt, endsAt, timeZone, status, meetUrl, business, name } }`.
  - 404: `{ ok: false, code: "not_found" }`.
- **`POST /api/meetings/<token>`** with `action=cancel`, or `action=move&slot_start=<iso>`.
  - 200: `{ ok: true, meeting: {...} }`. 409 when the slot is taken.
  - A native post gets a 303 back to `/meeting/<token>`.
- **`GET /meeting/<token>`** serves `meeting.html` (C writes it; B routes it) with `no-store`. The page reads the token from `location.pathname` and calls the JSON API.

## 6. Page markup the server rewrites (C writes it, B matches it exactly)

`company-intake.html` must contain each of these exactly once:

1. `<form id="meeting-form" class="meeting-form" action="/api/meetings" method="post">`. B inserts `<input type="hidden" name="_request_id" value="<uuid>">` right after it.
2. `<!-- slot-fallback -->` inside a `<noscript>` within that form. B replaces it with a `<fieldset class="slot-fallback">` of `<input type="radio" name="slot_start" value="<iso>">` options for the next five open days, labelled in the host zone, plus `<input type="hidden" name="time_zone" value="<host zone>">`. If slots aren't available, it says so in words.
3. `<p class="meeting-status" role="status" data-meeting-status hidden></p>`. On `?meeting=taken` or `?meeting=error`, B fills it with words and adds `tabindex="-1" autofocus`, removing `hidden`.

The form fields use the names in section 5. The visible field order is the one in `docs/plans/demo-meeting-scheduler-mockup.html`.

## 7. Static files (B registers them in `serve.mjs`; C creates them)

- Add `/schedule.css`, `/schedule.js` and `/meeting.html` (served only through `/meeting/<token>`).
- Remove `/demo.js`; C deletes the file.
- `/company-intake.html` keeps its path and redirects.
- Public pages get this CSP:

```
default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'
```

So no inline `<script>`, no `style=""` attributes and no inline `<style>` in pages. `el.style.x = ...` from JS is fine.

## 8. Team email: `scripts/quote-notify.mjs` (agent B)

- The `kind === "demo_meeting"` template has the subject `Demo booked: {business}, {Tue Dec 8, 2:00 PM CT}`. It shows the time in the host zone, the Meet link and the answers.
- It goes to the team only, because Google invites the prospect.
- It's sent only after the booking is confirmed, and only once per id.
