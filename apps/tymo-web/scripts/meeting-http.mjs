/**
 * The demo scheduler's endpoints (docs/plans/demo-meeting-contracts.md,
 * section 5) and the server-rendered parts of company-intake.html (section 6).
 *
 *   GET  /api/meetings/slots?from=YYYY-MM-DD&days=N  open times, cached 60 seconds per range
 *   POST /api/meetings                               book a time
 *   GET  /api/meetings/<token>                       one booking, for its manage page
 *   POST /api/meetings/<token>                       action=cancel, or action=move&slot_start=<iso>
 *
 * Booking: validate, then same-origin, honeypot and rate limit like
 * /api/intake. The slot is held in the database first (a unique index
 * referees double-booking), the host's calendar is checked again for that
 * slot, the Google Calendar event is created, and the hold becomes a
 * booking. Any failure frees the slot. The manage token is 32 random bytes;
 * only its SHA-256 is stored.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DateTime, IANAZone } from "luxon";
import { FormRequestError, createRateLimiter, formResult, readTextForm, sameOrigin, sendJson } from "./form-http.mjs";
import { uuidV4, validateAnswers, validateContact } from "./intake-http.mjs";
import { createVisitorConfirmation } from "./meeting-messages.mjs";
import { createQuoteNotifier, emailAndRecord, meetingAnswers, websiteHref } from "./quote-notify.mjs";

const bodyLimit = 64 * 1024;
const bookingFields = new Set([
  "business", "name", "email", "website",
  "offerings", "booking_workflow", "availability", "pricing_and_policies", "demo_priorities",
  "slot_start", "time_zone", "_gotcha", "_request_id",
]);
const manageFields = new Set(["action", "slot_start", "time_zone"]);
// The no-script slot list and a script-filled field may both send these; the first non-blank value wins.
const repeatable = new Set(["slot_start", "time_zone"]);
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const defaultDays = 35;
const maxDays = 42;
const slotsCacheMs = 60_000;
const maxCachedRanges = 64;
const replayMs = 30 * 60_000;
const maxReplays = 1000;
const bookingsPerWindow = 5;
// Slot lookups per client per 10 minutes: plenty for paging months, not enough to drain the calendar quota.
const slotLookupsPerWindow = 60;
const intakePage = "/company-intake.html";
const redirects = { taken: `${intakePage}?meeting=taken#book`, error: `${intakePage}?meeting=error#book` };

const messages = {
  unavailable: "Booking is temporarily unavailable. Please try again soon.",
  bookingFailed: "We couldn’t book that time. Please try again in a minute.",
  taken: "That time was just booked. Pick another.",
  pick: "Pick one of the open times.",
  crossSite: "Book your demo from the Tymo website.",
  tooMany: "Too many requests. Please wait and try again.",
  notFound: "That booking link isn’t valid. Check the link in your calendar invite.",
};
const formMessages = {
  wrongType: "Book your demo using the form on the Tymo website.",
  tooLarge: "Your request is too large. Shorten your answers and try again.",
  unreadable: "The request could not be read. Reload the page and try again.",
  invalidField: "The request has an invalid form field. Reload and try again.",
};
const statusCodes = { 400: "invalid", 403: "forbidden", 404: "not_found", 409: "slot_taken", 413: "invalid", 415: "invalid", 429: "rate_limited", 503: "unavailable" };

/** A refused meeting request: status, a machine code and the words the visitor sees. */
class MeetingError extends FormRequestError {
  constructor(status, code, message) {
    super(status, message);
    this.code = code;
  }
}

const slotTaken = () => new MeetingError(409, "slot_taken", messages.taken);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const iso = (dateTime) => dateTime.toUTC().toISO();

/**
 * The site's own address for links that leave the site (the calendar event):
 * TYMO_WEB_URL or Railway's domain. Only a local server falls back to the
 * request's Host; behind Railway an unconfigured address gives null, so no
 * visitor-supplied host ever lands in an invite.
 */
function siteUrl(env, request, behindRailway) {
  const configured = env.TYMO_WEB_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : "");
  if (configured) return configured.replace(/\/+$/, "");
  if (behindRailway) return null;
  return `http://${request.headers.host || "localhost"}`;
}

/** An ISO instant with an explicit offset ("...Z" or "...-06:00"), as UTC ISO; null otherwise. */
function parseInstant(value) {
  const text = String(value ?? "").trim();
  if (!text || text.length > 40 || !/(?:Z|[+-]\d{2}:\d{2})$/.test(text)) return null;
  const instant = DateTime.fromISO(text, { setZone: true });
  return instant.isValid ? iso(instant) : null;
}

/** Busy intervals with [start, end) cut out: a booking being moved doesn't block its own new time. */
function withoutInterval(busy, start, end) {
  const from = Date.parse(start);
  const to = Date.parse(end);
  return busy.flatMap((interval) => {
    const busyFrom = Date.parse(interval.start);
    const busyTo = Date.parse(interval.end);
    if (busyTo <= from || busyFrom >= to) return [interval];
    const pieces = [];
    if (busyFrom < from) pieces.push({ start: interval.start, end: start });
    if (busyTo > to) pieces.push({ start: end, end: interval.end });
    return pieces;
  });
}

const overlapsAny = (busy, from, to) =>
  busy.some((interval) => Date.parse(interval.start) < Date.parse(to) && Date.parse(interval.end) > Date.parse(from));

/** The event's notes: who booked, their answers and the absolute manage link. */
function eventDescription(booking, manageLink) {
  return [
    `Tymo demo for ${booking.business}.`,
    "",
    `Name: ${booking.name}`,
    `Email: ${booking.email}`,
    `Website: ${booking.website ? websiteHref(booking.website) : "No website"}`,
    ...meetingAnswers.filter(({ key }) => booking[key]).flatMap(({ key, label }) => ["", label, booking[key]]),
    ...(manageLink ? ["", `Reschedule or cancel: ${manageLink}`] : []),
  ].join("\n");
}

/**
 * What the manage page may show about a booking. The host's name is only ever
 * sent with a booking (here and in the booking response), never with open times.
 */
const publicMeeting = (meeting, hostName = null) => ({
  startsAt: meeting.startsAt,
  endsAt: meeting.endsAt,
  timeZone: meeting.timeZone,
  status: meeting.status,
  meetUrl: meeting.meetUrl,
  business: meeting.business,
  name: meeting.name,
  hostName,
});

/**
 * Returns { handle(request, response, pathname), slots(from, days),
 * fallbackSlots(options) }. `handle` answers /api/meetings and every path
 * under it. Scheduling answers 503 unless store, provider and config are all
 * set.
 *
 * store: openQuoteStore or createMemoryMeetingStore (quote-store.mjs).
 * provider: createMeetingProvider (meeting-google.mjs). config: meetingConfigFromEnv.
 * notify: quote-notify.mjs's notifier (null turns team emails off).
 * confirm: meeting-messages.mjs's confirmation email to the visitor (null turns it off).
 * now: the clock. env: for the site's public address in the event's manage link.
 * engine: the slot functions of meeting-slots.mjs (loaded on first use when omitted).
 */
export function createMeetingHandler({
  store = null,
  provider = null,
  config = null,
  behindRailway = false,
  notify = createQuoteNotifier(),
  confirm = createVisitorConfirmation(),
  now = () => new Date(),
  env = process.env,
  engine = null,
} = {}) {
  const available = Boolean(store && provider && config);
  const bookingRetryAfter = createRateLimiter(behindRailway, bookingsPerWindow);
  const manageRetryAfter = createRateLimiter(behindRailway);
  const slotsRetryAfter = createRateLimiter(behindRailway, slotLookupsPerWindow);
  // Checking our own bookings and taking the hold run one at a time, so two
  // requests can't both pass the buffer and daily-cap checks before either holds.
  let ownLock = Promise.resolve();
  const serialized = (task) => {
    const run = ownLock.then(task, task);
    ownLock = run.catch(() => {});
    return run;
  };
  const slotsCache = new Map();
  const replays = new Map();
  const inflight = new Map();
  let engineLoad;
  const slotEngine = async () => engine ?? (await (engineLoad ??= import("./meeting-slots.mjs")));
  const shown = (meeting) => publicMeeting(meeting, config?.hostName ?? null);

  const dayStart = (date) => DateTime.fromISO(date, { zone: config.timeZone }).startOf("day");
  const buffered = (start, end) => ({
    timeMin: iso(DateTime.fromISO(start).minus({ minutes: config.bufferMinutes })),
    timeMax: iso(DateTime.fromISO(end).plus({ minutes: config.bufferMinutes })),
  });

  /** Our own holds and bookings for a range: as busy intervals and as a count per host-zone day. */
  async function ownMeetings(timeMin, timeMax, ignoreStart = null) {
    const rows = (await store.meetingsBetween(timeMin, timeMax))
      .filter((row) => !ignoreStart || Date.parse(row.startsAt) !== Date.parse(ignoreStart));
    const bookedPerDay = {};
    for (const row of rows) {
      const date = DateTime.fromISO(row.startsAt, { zone: config.timeZone }).toISODate();
      bookedPerDay[date] = (bookedPerDay[date] ?? 0) + 1;
    }
    return { busy: rows.map((row) => ({ start: row.startsAt, end: row.endsAt })), bookedPerDay };
  }

  async function computeSlots(from, days) {
    const { generateSlots } = await slotEngine();
    const start = dayStart(from);
    const { timeMin, timeMax } = buffered(iso(start), iso(start.plus({ days })));
    const [calendarBusy, own] = await Promise.all([
      provider.freeBusy({ timeMin, timeMax }),
      ownMeetings(timeMin, timeMax),
    ]);
    const result = generateSlots({
      config, from, days, now: now(), busy: [...calendarBusy, ...own.busy], bookedPerDay: own.bookedPerDay,
    });
    // No host name here: who the call is with shows only after booking.
    return {
      timeZone: result.timeZone,
      minutes: result.minutes,
      firstDate: result.firstDate,
      lastDate: result.lastDate,
      days: result.days,
    };
  }

  /** Open times for `days` days from `from` (a host-zone date). One calendar call per range per minute. */
  function slots(from, days) {
    const key = `${from}/${days}`;
    const at = now().getTime();
    const hit = slotsCache.get(key);
    if (hit && hit.expires > at) return hit.promise;
    if (slotsCache.size >= maxCachedRanges) slotsCache.delete(slotsCache.keys().next().value);
    const entry = { expires: at + slotsCacheMs, promise: computeSlots(from, days) };
    slotsCache.set(key, entry);
    entry.promise.catch(() => {
      if (slotsCache.get(key) === entry) slotsCache.delete(key);
    });
    return entry.promise;
  }

  /**
   * The first `count` days with open times, for the page's no-script list:
   * { timeZone, days }, or null when times can't be loaded within `timeoutMs`
   * (a slow or failing calendar never breaks the page).
   */
  async function fallbackSlots({ count = 5, timeoutMs = 3000 } = {}) {
    if (!available) return null;
    let timer;
    try {
      const { slotWindow } = await slotEngine();
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs, null);
        timer.unref?.();
      });
      const result = await Promise.race([slots(slotWindow(config, now()).firstDate, defaultDays), timeout]);
      if (!result) {
        console.warn("[meetings] Open times took too long to load for the page.");
        return null;
      }
      return { timeZone: result.timeZone, days: result.days.filter((day) => day.slots.length > 0).slice(0, count) };
    } catch {
      console.warn("[meetings] Could not load open times for the page.");
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Throws 400 unless `startsAt` is on the slot grid, inside the window and past the notice, ignoring every busy time. */
  async function assertOnGrid(startsAt) {
    const { generateSlots, isOpenSlot } = await slotEngine();
    const date = DateTime.fromISO(startsAt, { zone: config.timeZone }).toISODate();
    let grid;
    try {
      grid = generateSlots({ config, from: date, days: 1, now: now(), busy: [], bookedPerDay: {} });
    } catch {
      throw new MeetingError(400, "invalid", messages.pick);
    }
    if (!isOpenSlot(grid, startsAt)) throw new MeetingError(400, "invalid", messages.pick);
    return date;
  }

  /** Throws 409 when our own holds and bookings (buffer and daily cap included) close `startsAt`. */
  async function assertFreeOfOwn(date, startsAt, ignoreStart = null) {
    const { generateSlots, isOpenSlot } = await slotEngine();
    const start = dayStart(date);
    const { timeMin, timeMax } = buffered(iso(start), iso(start.plus({ days: 1 })));
    const own = await ownMeetings(timeMin, timeMax, ignoreStart);
    const result = generateSlots({ config, from: date, days: 1, now: now(), busy: own.busy, bookedPerDay: own.bookedPerDay });
    if (!isOpenSlot(result, startsAt)) throw slotTaken();
  }

  /** Throws 409 when the host's calendar has something in [start - buffer, end + buffer), apart from `except`. */
  async function assertCalendarFree(startsAt, endsAt, except = null) {
    const { timeMin, timeMax } = buffered(startsAt, endsAt);
    let busy = await provider.freeBusy({ timeMin, timeMax });
    if (except) busy = withoutInterval(busy, except.startsAt, except.endsAt);
    if (overlapsAny(busy, timeMin, timeMax)) throw slotTaken();
  }

  function remember(id, body) {
    if (replays.size >= maxReplays) replays.delete(replays.keys().next().value);
    replays.set(id, { body, expires: now().getTime() + replayMs });
  }

  async function bookSlot(booking, request) {
    const { id } = booking;
    const replay = replays.get(id);
    if (replay && replay.expires > now().getTime()) return { status: 201, body: replay.body };
    const existing = await store.meetingById(id);
    if (existing && existing.status !== "failed") {
      throw new MeetingError(409, "duplicate", "This booking was already sent. Reload the page to book another time.");
    }

    const { slotEnd } = await slotEngine();
    const { startsAt } = booking;
    const date = await assertOnGrid(startsAt);
    const endsAt = slotEnd(config, startsAt);

    const token = randomBytes(32).toString("base64url");
    const manageUrl = `/meeting/${token}`;
    const site = siteUrl(env, request, behindRailway);
    const manageLink = site ? `${site}${manageUrl}` : null;
    const held = await serialized(async () => {
      await assertFreeOfOwn(date, startsAt);
      return store.holdMeeting({ ...booking, endsAt, tokenHash: sha256(token) });
    });
    if (!held) throw slotTaken();
    slotsCache.clear();

    // A retried failure gets a new event id: Google keeps deleted ids.
    const eventKey = existing ? randomUUID() : id;
    let event = null;
    let createFailed = null;
    try {
      // Another server instance may have held a neighbouring time meanwhile: check again, ignoring our own hold.
      await assertFreeOfOwn(date, startsAt, startsAt);
      // The host may have filled the time from their own calendar since the list loaded.
      await assertCalendarFree(startsAt, endsAt);
      try {
        event = await provider.createEvent({
          id: eventKey,
          startsAt,
          endsAt,
          timeZone: config.timeZone,
          summary: `Tymo demo · ${booking.business}`,
          description: eventDescription(booking, manageLink),
          attendee: { email: booking.email, name: booking.name },
        });
      } catch (error) {
        createFailed = error;
        throw error;
      }
      if (!(await store.confirmMeeting(id, { eventId: event.eventId, meetUrl: event.meetUrl }))) {
        throw new Error("The hold expired before the booking was confirmed.");
      }
    } catch (error) {
      await release(id, event, createFailed?.code === "unavailable" ? eventKey.replace(/-/g, "") : null);
      if (error instanceof MeetingError) throw error;
      console.warn(createFailed || !event
        ? "[meetings] Google Calendar couldn't book a demo; the slot was freed."
        : "[meetings] Could not save a booked demo; its event was cancelled and the slot freed.");
      throw new MeetingError(503, "unavailable", messages.bookingFailed);
    } finally {
      slotsCache.clear();
    }

    const body = {
      ok: true,
      meeting: { startsAt, endsAt, timeZone: booking.timeZone, meetUrl: event.meetUrl, manageUrl, hostName: config.hostName ?? null },
    };
    remember(id, body);
    // The team email goes once, after the booking is confirmed. It never delays or fails the response.
    void emailAndRecord(store, notify, {
      ...booking, kind: "demo_meeting", endsAt, meetUrl: event.meetUrl, hostTimeZone: config.timeZone, manageUrl: manageLink,
    });
    // So does the visitor's confirmation.
    if (confirm) {
      void Promise.resolve(confirm({ ...booking, endsAt, meetUrl: event.meetUrl, manageUrl: manageLink, hostName: config.hostName ?? null }))
        .catch(() => console.warn("[meetings] Could not send a confirmation email."));
    }
    return { status: 201, body };
  }

  /**
   * Undoes a booking that didn't complete: cancels its event (or, when the
   * create call's outcome is unknown, the event it may have made) and frees
   * the slot. Never throws.
   */
  async function release(id, event, maybeEventId) {
    const eventId = event?.eventId ?? maybeEventId;
    if (eventId) {
      try {
        await provider.cancelEvent({ eventId });
      } catch {
        console.warn("[meetings] Could not cancel the calendar event of a failed booking.");
      }
    }
    try {
      await store.failMeeting(id);
    } catch {
      console.warn("[meetings] Could not free the slot of a failed booking.");
    }
  }

  /** One booking per request id at a time: a concurrent retry waits for the first. */
  function bookOnce(booking, request) {
    const id = booking.id ?? randomUUID();
    if (inflight.has(id)) return inflight.get(id);
    const promise = bookSlot({ ...booking, id }, request).finally(() => inflight.delete(id));
    inflight.set(id, promise);
    return promise;
  }

  function validateBooking(form) {
    const contact = validateContact(form);
    const answers = validateAnswers(form, {
      required: new Set(["offerings"]),
      missing: "Tell us what people book with you.",
      labels: { offerings: "What do people book with you?" },
    });
    const id = form.get("_request_id")?.trim().toLowerCase() || null;
    if (id && !uuidV4.test(id)) throw new MeetingError(400, "invalid", "Reload the page and try again.");
    const startsAt = parseInstant(form.get("slot_start"));
    if (!startsAt) throw new MeetingError(400, "invalid", "Pick a time for your demo.");
    const zone = (form.get("time_zone") ?? "").trim();
    // Display only: an unknown zone falls back to the host's.
    const timeZone = zone.length <= 64 && IANAZone.isValidZone(zone) ? zone : null;
    return { id, ...contact, ...answers, startsAt, timeZone };
  }

  const fail = (result, error) => {
    if (error instanceof FormRequestError) {
      result(error.status, { ok: false, code: error.code ?? statusCodes[error.status] ?? "invalid", message: error.message });
      return;
    }
    console.warn("[meetings] Could not complete a meeting request.");
    result(503, { ok: false, code: "unavailable", message: messages.unavailable });
  };

  async function handleSlots(request, response) {
    const head = request.method === "HEAD";
    if (request.method !== "GET" && !head) {
      sendJson(response, 405, { ok: false, code: "invalid", message: "Use GET." }, { allow: "GET, HEAD" });
      return;
    }
    if (!available) {
      sendJson(response, 503, { ok: false, code: "unavailable", message: messages.unavailable }, {}, head);
      return;
    }
    const waitSeconds = slotsRetryAfter(request);
    if (waitSeconds) {
      sendJson(response, 429, { ok: false, code: "rate_limited", message: messages.tooMany }, { "retry-after": waitSeconds }, head);
      return;
    }
    const query = new URL(request.url ?? "/", "http://meetings.invalid").searchParams;
    const daysText = query.get("days") ?? String(defaultDays);
    const days = /^\d{1,2}$/.test(daysText) ? Number(daysText) : 0;
    let from = query.get("from");
    try {
      from ??= (await slotEngine()).slotWindow(config, now()).firstDate;
    } catch {
      sendJson(response, 503, { ok: false, code: "unavailable", message: messages.unavailable }, {}, head);
      return;
    }
    if (!datePattern.test(from) || !DateTime.fromISO(from).isValid || days < 1 || days > maxDays) {
      sendJson(response, 400, { ok: false, code: "invalid", message: `Ask for a date like 2026-12-07 and 1 to ${maxDays} days.` }, {}, head);
      return;
    }
    // Clip to the booking window before anything reaches the calendar, so odd dates can't cost a Google call.
    const { firstDate, lastDate } = (await slotEngine()).slotWindow(config, now());
    if (from > lastDate) {
      sendJson(response, 400, { ok: false, code: "invalid", message: `Pick a date up to ${lastDate}.` }, {}, head);
      return;
    }
    let span = days;
    if (from < firstDate) {
      span -= DateTime.fromISO(firstDate).diff(DateTime.fromISO(from), "days").days;
      from = firstDate;
    }
    span = Math.min(span, DateTime.fromISO(lastDate).diff(DateTime.fromISO(from), "days").days + 1);
    if (span < 1) span = 1;
    try {
      sendJson(response, 200, { ok: true, ...(await slots(from, span)) }, {}, head);
    } catch {
      console.warn("[meetings] Could not load open times.");
      sendJson(response, 503, { ok: false, code: "unavailable", message: messages.unavailable }, {}, head);
    }
  }

  async function handleBooking(request, response) {
    if (request.method !== "POST") {
      sendJson(response, 405, { ok: false, code: "invalid", message: formMessages.wrongType }, { allow: "POST" }, request.method === "HEAD");
      return;
    }
    const result = (status, body, extraHeaders = {}) => formResult(request, response, status, body, extraHeaders, {
      sent: body.meeting?.manageUrl ? `${body.meeting.manageUrl}?booked=1` : `${intakePage}#book`,
      error: status === 409 ? redirects.taken : redirects.error,
    });
    if (!sameOrigin(request, behindRailway)) {
      result(403, { ok: false, code: "forbidden", message: messages.crossSite });
      return;
    }
    const waitSeconds = bookingRetryAfter(request);
    if (waitSeconds) {
      result(429, { ok: false, code: "rate_limited", message: messages.tooMany }, { "retry-after": waitSeconds });
      return;
    }
    try {
      const form = await readTextForm(request, { fields: bookingFields, repeatable, limit: bodyLimit, messages: formMessages });
      if (form.get("_gotcha")?.trim()) {
        result(201, { ok: true, meeting: null });
        return;
      }
      const booking = validateBooking(form);
      if (!available) throw new MeetingError(503, "unavailable", messages.unavailable);
      booking.timeZone ??= config.timeZone;
      const outcome = await bookOnce(booking, request);
      if (!response.destroyed) result(outcome.status, outcome.body);
    } catch (error) {
      if (!response.destroyed) fail(result, error);
    }
  }

  async function cancelBooking(meeting, tokenHash) {
    if (meeting.status === "cancelled") return shown(meeting);
    if (meeting.status !== "booked") {
      throw new MeetingError(409, "not_booked", "This demo isn’t booked, so there’s nothing to cancel.");
    }
    try {
      if (meeting.eventId) await provider.cancelEvent({ eventId: meeting.eventId });
    } catch {
      console.warn("[meetings] Google Calendar couldn't cancel a demo.");
      throw new MeetingError(503, "unavailable", "We couldn’t cancel right now. Please try again in a minute.");
    }
    await store.cancelMeeting(tokenHash);
    slotsCache.clear();
    return { ...shown(meeting), status: "cancelled" };
  }

  async function moveBooking(meeting, tokenHash, form) {
    if (meeting.status !== "booked") {
      throw new MeetingError(409, "not_booked", "This demo isn’t booked anymore. Book a new time.");
    }
    const startsAt = parseInstant(form.get("slot_start"));
    if (!startsAt) throw new MeetingError(400, "invalid", "Pick a new time for your demo.");
    if (Date.parse(startsAt) === Date.parse(meeting.startsAt)) return shown(meeting);
    const { slotEnd } = await slotEngine();
    const date = await assertOnGrid(startsAt);
    const endsAt = slotEnd(config, startsAt);
    const movedRow = await serialized(async () => {
      await assertFreeOfOwn(date, startsAt, meeting.startsAt);
      return store.moveMeeting(tokenHash, { startsAt, endsAt });
    });
    if (!movedRow) throw slotTaken();
    slotsCache.clear();

    let moved;
    try {
      await assertFreeOfOwn(date, startsAt, startsAt);
      await assertCalendarFree(startsAt, endsAt, meeting);
      moved = await provider.moveEvent({ eventId: meeting.eventId, startsAt, endsAt });
    } catch (error) {
      // Put the booking back at its old time.
      let restored = false;
      try {
        restored = await store.moveMeeting(tokenHash, { startsAt: meeting.startsAt, endsAt: meeting.endsAt });
      } catch {
        restored = false;
      }
      // The calendar event never moved: if the old time was taken meanwhile, the row and the event now disagree.
      if (!restored) console.error(`[meetings] Demo ${meeting.id} needs attention: its old time couldn't be restored after a failed move.`);
      slotsCache.clear();
      if (error instanceof MeetingError) throw error;
      console.warn("[meetings] Google Calendar couldn't move a demo.");
      throw new MeetingError(503, "unavailable", "We couldn’t move your demo right now. Please try again in a minute.");
    }
    let { meetUrl } = meeting;
    if (moved?.meetUrl && moved.meetUrl !== meetUrl) {
      meetUrl = moved.meetUrl;
      try {
        await store.confirmMeeting(meeting.id, { eventId: meeting.eventId, meetUrl });
      } catch {
        console.warn("[meetings] Could not save a moved demo's new Meet link.");
      }
    }
    return { ...shown(meeting), startsAt, endsAt, meetUrl };
  }

  async function handleManage(request, response, token) {
    const valid = tokenPattern.test(token);
    if (request.method === "GET" || request.method === "HEAD") {
      const head = request.method === "HEAD";
      if (!store) {
        sendJson(response, 503, { ok: false, code: "unavailable", message: messages.unavailable }, {}, head);
        return;
      }
      try {
        const meeting = valid ? await store.meetingByTokenHash(sha256(token)) : null;
        if (!meeting) sendJson(response, 404, { ok: false, code: "not_found", message: messages.notFound }, {}, head);
        else sendJson(response, 200, { ok: true, meeting: shown(meeting) }, {}, head);
      } catch {
        console.warn("[meetings] Could not load a booking.");
        sendJson(response, 503, { ok: false, code: "unavailable", message: messages.unavailable }, {}, head);
      }
      return;
    }
    if (request.method !== "POST") {
      sendJson(response, 405, { ok: false, code: "invalid", message: "Use GET or POST." }, { allow: "GET, HEAD, POST" });
      return;
    }
    const page = valid ? `/meeting/${token}` : intakePage;
    const result = (status, body, extraHeaders = {}) => formResult(request, response, status, body, extraHeaders, {
      sent: page,
      error: `${page}?meeting=${status === 409 ? "taken" : "error"}`,
    });
    if (!sameOrigin(request, behindRailway)) {
      result(403, { ok: false, code: "forbidden", message: "Change your demo from its page on the Tymo website." });
      return;
    }
    const waitSeconds = manageRetryAfter(request);
    if (waitSeconds) {
      result(429, { ok: false, code: "rate_limited", message: messages.tooMany }, { "retry-after": waitSeconds });
      return;
    }
    try {
      const form = await readTextForm(request, { fields: manageFields, repeatable, limit: 4 * 1024, messages: formMessages });
      const action = form.get("action");
      if (action !== "cancel" && action !== "move") throw new MeetingError(400, "invalid", "Choose to move or cancel your demo.");
      if (!available) throw new MeetingError(503, "unavailable", messages.unavailable);
      const tokenHash = sha256(token);
      const meeting = valid ? await store.meetingByTokenHash(tokenHash) : null;
      if (!meeting) throw new MeetingError(404, "not_found", messages.notFound);
      const updated = action === "cancel" ? await cancelBooking(meeting, tokenHash) : await moveBooking(meeting, tokenHash, form);
      if (!response.destroyed) result(200, { ok: true, meeting: updated });
    } catch (error) {
      if (!response.destroyed) fail(result, error);
    }
  }

  /** Answers /api/meetings and every path under it. */
  async function handle(request, response, pathname) {
    if (pathname === "/api/meetings/slots") return handleSlots(request, response);
    if (pathname === "/api/meetings") return handleBooking(request, response);
    const token = pathname.slice("/api/meetings/".length);
    if (pathname.startsWith("/api/meetings/") && token && !token.includes("/")) return handleManage(request, response, token);
    sendJson(response, 404, { ok: false, code: "not_found", message: "Not found." }, {}, request.method === "HEAD");
  }

  return { handle, slots, fallbackSlots };
}

const formMarker = '<form id="meeting-form" class="meeting-form" action="/api/meetings" method="post">';
const fallbackMarker = "<!-- slot-fallback -->";
const statusMarker = '<p class="meeting-status" role="status" data-meeting-status hidden></p>';
const stateMessages = {
  taken: "That time was just booked. Pick another.",
  error: "We couldn’t book that time. Check your details and pick a time again.",
};

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** "Central Time" for America/Chicago; the IANA name when Intl has no generic name. */
export function zoneName(timeZone, at = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" }).formatToParts(at);
    return parts.find((part) => part.type === "timeZoneName")?.value ?? timeZone;
  } catch {
    return timeZone;
  }
}

/** The no-script slot list: radio buttons for the next open days, labelled in the host zone, or why there are none. */
function slotFallback(fallback, timeZone) {
  const zone = fallback?.timeZone || timeZone || "America/Chicago";
  if (!fallback) {
    return '<fieldset class="slot-fallback"><legend>Pick a time</legend>'
      + "<p>Open times can’t be shown right now. Reload the page in a minute to try again.</p></fieldset>";
  }
  if (fallback.days.length === 0) {
    return '<fieldset class="slot-fallback"><legend>Pick a time</legend>'
      + "<p>No times are open right now. Please check back soon.</p></fieldset>";
  }
  const days = fallback.days.map(({ date, slots }) => {
    const heading = DateTime.fromISO(date, { zone }).toFormat("cccc, LLLL d");
    const options = slots.map((slot) => {
      const time = DateTime.fromISO(slot, { zone: "utc" }).setZone(zone).toFormat("h:mm a");
      return `<label class="slot-fallback-option"><input type="radio" name="slot_start" value="${escapeHtml(slot)}" required> ${escapeHtml(time)}</label>`;
    }).join("");
    return `<div class="slot-fallback-day" role="group" aria-labelledby="slot-day-${escapeHtml(date)}">`
      + `<p class="slot-fallback-date" id="slot-day-${escapeHtml(date)}">${escapeHtml(heading)}</p>${options}</div>`;
  }).join("");
  return `<fieldset class="slot-fallback"><legend>Pick a time <span>(times in ${escapeHtml(zoneName(zone))})</span></legend>`
    + `<input type="hidden" name="time_zone" value="${escapeHtml(zone)}">${days}</fieldset>`;
}

/**
 * company-intake.html as served: the meeting form gets a fresh retry id, the
 * no-script slot list replaces `<!-- slot-fallback -->`, and a native post's
 * failure (state "taken" or "error", from ?meeting=) fills the status line.
 * fallbackSlots: fallbackSlots()'s result, or null when times couldn't load.
 * timeZone: the host zone, for labels. Returns the original bytes when the
 * form isn't found; a marker that is missing is left out.
 */
export function renderSchedulePage(source, { state = null, fallbackSlots = null, timeZone = null } = {}) {
  const html = source.toString("utf8");
  if (!html.includes(formMarker)) return source;
  const retryId = html.includes('name="_request_id"') ? "" : `<input type="hidden" name="_request_id" value="${randomUUID()}">`;
  let out = html.replace(formMarker, () => formMarker + retryId);
  out = out.replace(fallbackMarker, () => slotFallback(fallbackSlots, timeZone));
  const message = Object.hasOwn(stateMessages, state ?? "") ? stateMessages[state] : null;
  if (message) {
    out = out.replace(statusMarker, () => `<p class="meeting-status" role="status" data-meeting-status tabindex="-1" autofocus>${message}</p>`);
  }
  return Buffer.from(out);
}
