# Plan: replace the demo intake form with a Google Meet scheduler

Status: proposed, 2026-12-05. Owner app: `apps/tymo-web`. Visual reference: [`demo-meeting-scheduler-mockup.html`](demo-meeting-scheduler-mockup.html) (open in a browser).

## Goal

Today a prospect fills nine fields, then waits for us to email them a time. Instead they pick a 30-minute slot, give us four short answers, and leave with a Google Calendar invite and a Meet link. Google sends the invite. We still get an internal email and an `/admin` row.

Success looks like:

- A prospect books in under a minute, on a 375px phone, with no email back-and-forth.
- The event lands on the host's Workspace calendar with a Meet link. The prospect is a guest and gets Google's invite.
- Nobody can double-book a slot, even with two people on the same time.
- The page looks like the rest of the site: cream paper, navy ink, sand and bronze accents, Georgia italics, hairlines, status in words.

## Decision: our own UI on the Google Calendar API

| Option | Custom look | Cost | Data back to us | Verdict |
|---|---|---|---|---|
| Google appointment schedule embed | Button color and iframe size only | Included in Workspace | None (no webhook) | Fast, but looks like Google |
| Cal.com or Calendly embed | Colors only; branding removal is paid | $0 to $12 a month | Webhooks | Still their flow in an iframe |
| **Calendar API from `tymo-web`** | **Full** | **Free** | **Ours** | **Chosen** |

- Availability comes from `freebusy.query` on the host calendar, minus our own rules: working hours, buffer, daily cap, minimum notice, booking window.
- Booking calls `events.insert` with `conferenceDataVersion=1`, `sendUpdates=all` and a `hangoutsMeet` create request. Without `conferenceDataVersion=1`, Google silently skips the Meet link. Without `sendUpdates=all`, Gmail users get no invite.
- Auth is a service account with domain-wide delegation, impersonating one Workspace user (the host). A plain service account can't invite attendees (`forbiddenForServiceAccounts`). We grant only two scopes: `calendar.events` and `calendar.freebusy`.
- No `googleapis` dependency. We sign the RS256 JWT with `node:crypto` and call the REST endpoints with `fetch`, the same way `quote-notify.mjs` calls Resend. That keeps `tymo-web` at two dependencies (`pg`, plus `luxon` for time zones).
- A `fake` provider generates slots and a placeholder Meet URL for local dev and tests, like `PAYMENTS_MODE=fake`. Production refuses `fake`.

## The new journey

```
/company-intake.html (also /demo)
 01 Time        month calendar  ->  slots for the chosen day  ->  "Confirm 2:00 PM ->"
 02 Details     name, email, business, website (optional), "What do people book with you?"
                + "Add more for your demo" disclosure: the old optional questions
 03 Confirmed   calendar chip, Meet link, "Add to Google Calendar", reschedule and cancel
/meeting/:token  manage page: reschedule (back to step 01) or cancel
```

- Step 01 opens on the first day with open slots, not on today.
- Time zone is detected with `Intl.DateTimeFormat().resolvedOptions().timeZone` and shown in words ("Times in Central Time"), with a select to change it. Working hours are applied in the host's time zone on the server.
- On step 02, only four inputs are required. `booking_workflow`, `availability`, `pricing_and_policies` and `demo_priorities` move into an optional disclosure. Answers still land in the same columns, so `/admin` keeps working.
- Without JavaScript, the server renders the next five days of slots as radio buttons inside the same form, so a native post still books. This follows the existing progressive-enhancement pattern (`renderIntakePage`, 303 redirects).
- If Google is down or a slot was just taken, the person stays on step 01. The slot list refreshes and the status line says so in words ("That time was just booked. Pick another.").

## Server design (`apps/tymo-web/scripts/`)

New modules, all `node:test` covered:

| File | Owns |
|---|---|
| `meeting-config.mjs` | Reads and validates `TYMO_MEETING_*` env vars. Fails closed in production when `fake` is set. |
| `meeting-slots.mjs` | Pure function: hours, rules and busy intervals in, UTC slot list out. Luxon, DST-safe. Most tests live here. |
| `meeting-google.mjs` | JWT signing, token cache, `freeBusy`, `createEvent`, `patchEvent`, `deleteEvent`. Injected `fetch`. |
| `meeting-fake.mjs` | The same interface, in memory. |
| `meeting-http.mjs` | `GET /api/meetings/slots`, `POST /api/meetings`, `GET /meeting/:token`, `POST /api/meetings/:token` (reschedule or cancel). Reuses `form-http.mjs` (same-origin, rate limit, body limit, `formResult`). |

Booking sequence (`POST /api/meetings`):

1. Validate. Reuse `validateIntake` rules for the contact fields, plus `slot_start` (an ISO instant that must be on the generated slot grid) and `time_zone` (IANA, display only).
2. Honeypot, same-origin and rate limit as today. Bookings get a tighter limit: 5 per 10 minutes per IP.
3. Insert the row as `meeting_status='holding'`. A partial unique index on `meeting_starts_at WHERE meeting_status IN ('holding','booked')` makes the database the referee for double-booking.
4. Re-check `freeBusy` for that one slot (the host may have filled it from Gmail).
5. `events.insert`. Description: the business, their answers, and the manage link. Attendee: the prospect.
6. Update the row to `booked` with `google_event_id` and `meet_url`. On any failure, mark it `failed`, which frees the slot, and return 409 or 503 with words.
7. Respond `{ok, startsAt, endsAt, meetUrl, manageUrl, calendarUrl}`, then `void emailAndRecord(...)` for the team email.

Manage links use a random 32-byte token. Only its SHA-256 goes in the database, the same pattern as `issue-company-key.mjs`.

`GET /api/meetings/slots?from=2026-12-07&days=35` returns `{timeZone, days: [{date, slots: [iso...]}]}`. Cache it in memory for 60 seconds per range, so loading the calendar costs one Google call.

## Data (additive only)

Extend `tymo_quote_requests` in the `schema` string in `quote-store.mjs`, under the existing advisory lock:

```sql
ALTER TABLE public.tymo_quote_requests
  ADD COLUMN IF NOT EXISTS meeting_starts_at timestamptz,
  ADD COLUMN IF NOT EXISTS meeting_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS meeting_time_zone varchar(64),
  ADD COLUMN IF NOT EXISTS meeting_status varchar(20),    -- holding | booked | cancelled | failed
  ADD COLUMN IF NOT EXISTS google_event_id varchar(1024),
  ADD COLUMN IF NOT EXISTS meet_url varchar(300),
  ADD COLUMN IF NOT EXISTS manage_token_hash char(64);
CREATE UNIQUE INDEX IF NOT EXISTS tymo_meeting_slot_taken
  ON public.tymo_quote_requests (meeting_starts_at)
  WHERE meeting_status IN ('holding', 'booked');
```

New `kind = 'demo_meeting'`. Old `company_intake` rows stay as they are.

- `admin-render.mjs`: `requestType` learns `demo_meeting` ("Demo booked"). Cards show the meeting time in Central time, the status in words, and the Meet link. Add an "Upcoming" filter.
- `quote-notify.mjs`: new template "Demo booked: {business}, Tue Dec 8, 2:00 PM CT", with the Meet link and answers. It goes to the team only, because Google already emails the prospect.

## Configuration (Railway `tymo` service only)

| Variable | Example | Notes |
|---|---|---|
| `TYMO_MEETING_PROVIDER` | `google` | `fake` locally; refused when `NODE_ENV=production` |
| `GOOGLE_SA_CLIENT_EMAIL` | `...@...iam.gserviceaccount.com` | |
| `GOOGLE_SA_PRIVATE_KEY` | pasted with `--stdin` | Escaped `\n` converted back to newlines; never in chat or the repo |
| `TYMO_MEETING_HOST_EMAIL` | the host's Workspace address | Impersonated user, event organizer |
| `TYMO_MEETING_HOST_NAME` | shown on the page | Kept out of source, since the repo is public |
| `TYMO_MEETING_TIME_ZONE` | `America/Chicago` | |
| `TYMO_MEETING_HOURS` | `mon-fri 09:00-17:00` | |
| `TYMO_MEETING_MINUTES` / `_BUFFER` / `_MAX_PER_DAY` / `_NOTICE_HOURS` / `_WINDOW_DAYS` | `30 / 15 / 6 / 12 / 30` | |

One-time Google setup (founder): create a Cloud project, enable the Calendar API, create a service account and JSON key. Then in admin.google.com go to Security → API controls → Domain-wide delegation, add the client ID with the two scopes, and confirm Meet is on for the host's organizational unit. Step-by-step goes in `docs/DEPLOY.md`.

## Visual redesign

The mockup is the spec. The ideas behind it:

- **Keep the editorial two columns.** The left column becomes the meeting brief: kicker "Free demo · 30 minutes", headline "Pick a time to *talk.*", host line, "On Google Meet", and three numbered "what we'll cover" items in the `lower.css` mono-numbered style.
- **The right column is a "slip"**, borrowed from "Your side of the desk" on the homepage. It is a cream card with hairline rules, the stepper `01 Time — 02 Details — 03 Confirmed` across its top, and the status always in words.
- **Calendar.** Month name in Georgia ("December *2026*"), `tabular-nums` days. Open days are navy with a bronze dot under them, closed days are muted, and today has a hairline ring. The selected day is a navy disc with the sand halo (`0 0 0 3px #ead2ad80`).
- **Slots.** Hairline rows. Choosing one splits it into the time plus a navy "Confirm →" button. The day header reads "Monday, December 7", with "6 times open" in words.
- **Confirmation** reuses `.desk-calendar-entry` ("Mon | On the schedule 12:30 PM"). Next to it: the Meet link, "Add to Google Calendar", and "Need a different time?".
- **Motion.** The 180ms `cubic-bezier(.2,.7,.3,1)` reveal from `product.js`, all behind `prefers-reduced-motion`. No shadows and no new colors.
- **Mobile at 375px.** A single column with the brief compressed to two lines. The calendar is full width, slots are a two-column grid, and a sticky bottom bar shows the chosen time and the Confirm button. Tap targets are at least 44px.
- **Accessibility.** The calendar is a `grid` with arrow-key movement and `aria-selected`. Slots are radio inputs. A `role=status` region announces "6 times open on Monday".

## Files touched

- `company-intake.html`: rewritten. The file name stays so every link keeps working. Title becomes "Book a demo · Tymo".
- `demo.js`: replaced by `schedule.js` (register it in `serve.mjs` `publicPages`). The dead `#from-demo` prefill and the Formspree leftovers go away.
- New `schedule.css`, listed in `publicPages` and in `serve.test.mjs:77`.
- `serve.mjs`: routes `/api/meetings*` and `/meeting/*`, and adds a CSP to public pages now that nothing third-party loads.
- `intake-http.mjs`: kept so in-flight native posts and old tests still work, but no page posts to it. Remove it in a later cleanup.
- Copy: `faq.html:22-24` ("reply within 24 hours" becomes "pick a time that suits you"), and `index.html:1011-1019` ("Book my free demo" stays). Docs: `apps/tymo-web/README.md`, `docs/DEPLOY.md` (env table and Google setup), `docs/MARKETING.md`, `AGENT_NOTES.md`.

## How the work runs with parallel agents

First (me, ~1 hour): freeze the contracts. That means the provider interface (`freeBusy`, `createEvent`, `patchEvent`, `deleteEvent`), the HTTP request and response shapes above, and the SQL. Every agent builds against these, so none waits on another.

| Agent | Owns (no file overlap) | Done when |
|---|---|---|
| A · Slots and Google | `meeting-config`, `meeting-slots`, `meeting-google`, `meeting-fake` + tests | DST, buffer, cap and notice tests pass; the JWT test uses a throwaway key |
| B · HTTP, store, admin, email | `meeting-http`, `quote-store`, `admin-render`, `quote-notify`, `serve.mjs` + tests | Booking sequence tested against the fake provider, including a double-book race |
| C · Front end | `company-intake.html`, `schedule.css`, `schedule.js` | Matches the mockup at 375px and 1440px, keyboard-complete, no-JS path works |
| D · Copy and docs | `faq.html`, `index.html` copy, README, DEPLOY, MARKETING, AGENT_NOTES | Google setup runbook done; no real names in the repo |

Then one integration pass (me): run the full flow in the browser preview against `fake`, then a reviewer agent on the whole diff, then `npm test -w @tymo/tymo-web`, `npm run typecheck`, `npm run lint`. Last, a real booking on staging once the founder has set up Google.

## Open decisions for the founder

1. **Host calendar.** Who is the call with? This sets `TYMO_MEETING_HOST_EMAIL`. A shared `calls@` mailbox works, but then invites come from that address.
2. **Hours and rules.** Default is Mon–Fri 9–5 Central, 15-minute buffer, at most 6 a day, 12 hours' notice, 30 days ahead.
3. **Required answers.** Default is that only "What do people book with you?" stays required.
4. **Auth.** Domain-wide delegation (default) or a single-user OAuth refresh token. The code is the same; only setup differs.
