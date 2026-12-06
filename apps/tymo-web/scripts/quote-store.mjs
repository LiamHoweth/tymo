import { randomUUID } from "node:crypto";
import pg from "pg";

/** Startup schema: idempotent, run under an advisory lock by every instance. */
export const schema = `
  CREATE TABLE IF NOT EXISTS public.tymo_quote_requests (
    id uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    name varchar(100) NOT NULL,
    business varchar(140) NOT NULL,
    business_type varchar(100) NOT NULL,
    email varchar(254) NOT NULL,
    phone varchar(40),
    message varchar(2000)
  );
  CREATE INDEX IF NOT EXISTS tymo_quote_requests_received
    ON public.tymo_quote_requests (created_at DESC, id DESC);
  -- The request email's outcome (see quote-notify.mjs emailRecord): null until recorded.
  ALTER TABLE public.tymo_quote_requests
    ADD COLUMN IF NOT EXISTS email_status varchar(20),
    ADD COLUMN IF NOT EXISTS email_detail varchar(200),
    ADD COLUMN IF NOT EXISTS email_to varchar(500),
    ADD COLUMN IF NOT EXISTS email_at timestamptz;
  -- Company intake (demo) requests share this table: kind says which form sent the row.
  -- kind: 'quote' | 'company_intake'. Quote rows leave the intake answers null and
  -- intake rows leave business_type, phone and message null.
  ALTER TABLE public.tymo_quote_requests
    ADD COLUMN IF NOT EXISTS kind varchar(30) NOT NULL DEFAULT 'quote',
    ADD COLUMN IF NOT EXISTS website varchar(300),
    ADD COLUMN IF NOT EXISTS offerings varchar(4000),
    ADD COLUMN IF NOT EXISTS booking_workflow varchar(4000),
    ADD COLUMN IF NOT EXISTS availability varchar(3000),
    ADD COLUMN IF NOT EXISTS pricing_and_policies varchar(3000),
    ADD COLUMN IF NOT EXISTS demo_priorities varchar(3000);
  -- Widen business and name to the intake form's limits. Only ever widens, so reruns are no-ops.
  DO $$
  DECLARE
    business_length integer;
    name_length integer;
    business_type_nullable text;
  BEGIN
    SELECT character_maximum_length INTO business_length FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tymo_quote_requests' AND column_name = 'business';
    SELECT character_maximum_length INTO name_length FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tymo_quote_requests' AND column_name = 'name';
    SELECT is_nullable INTO business_type_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tymo_quote_requests' AND column_name = 'business_type';
    IF business_length < 160 THEN
      ALTER TABLE public.tymo_quote_requests ALTER COLUMN business TYPE varchar(160);
    END IF;
    IF name_length < 120 THEN
      ALTER TABLE public.tymo_quote_requests ALTER COLUMN name TYPE varchar(120);
    END IF;
    IF business_type_nullable = 'NO' THEN
      ALTER TABLE public.tymo_quote_requests ALTER COLUMN business_type DROP NOT NULL;
    END IF;
  END $$;
  -- Booked demo meetings (kind 'demo_meeting', see meeting-http.mjs) keep the intake columns
  -- plus their time. meeting_status: holding | booked | cancelled | failed. The partial
  -- unique index referees double-booking; only the manage token's SHA-256 is stored.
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
`;

/** Every column, in the row contract's order (the admin pages read these). The manage token hash is never listed. */
export const columns = [
  "id", "created_at", "kind", "name", "business", "business_type", "email", "phone", "message",
  "website", "offerings", "booking_workflow", "availability", "pricing_and_policies", "demo_priorities",
  "email_status", "email_detail", "email_to", "email_at",
  "meeting_starts_at", "meeting_ends_at", "meeting_time_zone", "meeting_status", "google_event_id", "meet_url",
].join(", ");

/** A hold that never resolved (the process stopped mid-booking) frees its slot after this long. */
export const staleHoldMinutes = 5;

const meetingColumns = `id, created_at, kind, name, business, email, website, offerings, booking_workflow, availability,
  pricing_and_policies, demo_priorities, meeting_starts_at, meeting_ends_at, meeting_time_zone, meeting_status,
  google_event_id, meet_url`;

/**
 * Holds a slot for a new demo meeting. A failed attempt with the same id is
 * reused (the visitor retried); any other row with that id is left alone.
 */
export const meetingHold = `INSERT INTO public.tymo_quote_requests
  (id, kind, name, business, email, website, offerings, booking_workflow, availability, pricing_and_policies, demo_priorities,
   meeting_starts_at, meeting_ends_at, meeting_time_zone, meeting_status, manage_token_hash)
  VALUES ($1, 'demo_meeting', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'holding', $14)
  ON CONFLICT (id) DO UPDATE SET
    created_at = now(), name = EXCLUDED.name, business = EXCLUDED.business, email = EXCLUDED.email,
    website = EXCLUDED.website, offerings = EXCLUDED.offerings, booking_workflow = EXCLUDED.booking_workflow,
    availability = EXCLUDED.availability, pricing_and_policies = EXCLUDED.pricing_and_policies,
    demo_priorities = EXCLUDED.demo_priorities, meeting_starts_at = EXCLUDED.meeting_starts_at,
    meeting_ends_at = EXCLUDED.meeting_ends_at, meeting_time_zone = EXCLUDED.meeting_time_zone,
    meeting_status = 'holding', google_event_id = NULL, meet_url = NULL, manage_token_hash = EXCLUDED.manage_token_hash
  WHERE tymo_quote_requests.kind = 'demo_meeting' AND tymo_quote_requests.meeting_status = 'failed'`;

/** meetingHold's parameters from a meeting (see holdMeeting). */
export function meetingValues(meeting) {
  return [
    meeting.id,
    meeting.name,
    meeting.business,
    meeting.email,
    meeting.website || null,
    meeting.offerings,
    meeting.bookingWorkflow || null,
    meeting.availability || null,
    meeting.pricingAndPolicies || null,
    meeting.demoPriorities || null,
    meeting.startsAt,
    meeting.endsAt,
    meeting.timeZone,
    meeting.tokenHash,
  ];
}

const isoOrNull = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());

/** A demo meeting row as the meeting handler reads it: camelCase, instants as ISO strings. */
export function meetingFromRow(row) {
  return {
    id: row.id,
    createdAt: isoOrNull(row.created_at),
    name: row.name,
    business: row.business,
    email: row.email,
    website: row.website ?? null,
    offerings: row.offerings ?? null,
    bookingWorkflow: row.booking_workflow ?? null,
    availability: row.availability ?? null,
    pricingAndPolicies: row.pricing_and_policies ?? null,
    demoPriorities: row.demo_priorities ?? null,
    startsAt: isoOrNull(row.meeting_starts_at),
    endsAt: isoOrNull(row.meeting_ends_at),
    timeZone: row.meeting_time_zone,
    status: row.meeting_status,
    eventId: row.google_event_id ?? null,
    meetUrl: row.meet_url ?? null,
  };
}

/** True for PostgreSQL's unique violation on the slot index: someone holds that time. */
const slotTaken = (error) => error?.code === "23505" && error?.constraint === "tymo_meeting_slot_taken";

export const intakeInsert = `INSERT INTO public.tymo_quote_requests
  (id, kind, name, business, email, website, offerings, booking_workflow, availability, pricing_and_policies, demo_priorities)
  VALUES ($1, 'company_intake', $2, $3, $4, $5, $6, $7, $8, $9, $10)
  ON CONFLICT (id) DO NOTHING`;

/** intakeInsert's parameters from a validated intake (see intake-http.mjs); blank optional answers become null. */
export function intakeValues(intake) {
  return [
    intake.id ?? randomUUID(),
    intake.name,
    intake.business,
    intake.email,
    intake.website || null,
    intake.offerings,
    intake.bookingWorkflow,
    intake.availability || null,
    intake.pricingAndPolicies || null,
    intake.demoPriorities || null,
  ];
}

async function createSchema(pool) {
  const client = await pool.connect();
  let failure;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tymo:quote-schema'))");
    await client.query(schema);
    await client.query("COMMIT");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Failed migrations discard the connection, rolling back its transaction.
    client.release(failure);
  }
}

/** This store connects only to the dedicated Tymo marketing database. */
export function openQuoteStore(connectionString) {
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
  });
  pool.on("error", () => console.warn("[quotes] Idle database connection closed unexpectedly."));

  let initialized;
  function initialize() {
    initialized ??= createSchema(pool).catch((error) => {
      initialized = undefined;
      throw error;
    });
    return initialized;
  }

  return {
    initialize,
    async ready() {
      await initialize();
      await pool.query("SELECT id FROM public.tymo_quote_requests LIMIT 0");
    },
    /** Resolves true when this saved a new request, false for a retried form (same id). */
    async save({ id, name, business, businessType, email, phone, message }) {
      await initialize();
      const result = await pool.query(
        `INSERT INTO public.tymo_quote_requests (id, kind, name, business, business_type, email, phone, message)
         VALUES ($1, 'quote', $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [id ?? randomUUID(), name, business, businessType, email, phone, message],
      );
      return result.rowCount > 0;
    },
    /** Saves a company intake (demo request). Resolves true for a new row, false for a retried form (same id). */
    async saveIntake(intake) {
      await initialize();
      const result = await pool.query(intakeInsert, intakeValues(intake));
      return result.rowCount > 0;
    },
    async list(limit) {
      const result = await pool.query(
        `SELECT ${columns} FROM public.tymo_quote_requests ORDER BY created_at DESC, id DESC LIMIT $1`,
        [limit],
      );
      return result.rows;
    },
    /** One request by id, or null. */
    async get(id) {
      const result = await pool.query(`SELECT ${columns} FROM public.tymo_quote_requests WHERE id = $1`, [id]);
      return result.rows[0] ?? null;
    },
    /** Saves how the request email went: { status, detail, to } from emailRecord, stamped now. */
    async recordEmail(id, { status, detail, to }) {
      await initialize();
      await pool.query(
        `UPDATE public.tymo_quote_requests
         SET email_status = $2, email_detail = $3, email_to = $4, email_at = now()
         WHERE id = $1`,
        [id, status, detail, to],
      );
    },
    /**
     * Holds `meeting.startsAt` for a new demo meeting: { id, name, business,
     * email, website, offerings, bookingWorkflow, availability,
     * pricingAndPolicies, demoPriorities, startsAt, endsAt, timeZone,
     * tokenHash }. Resolves true when held, false when the slot is taken (or
     * the id belongs to another row). Stale holds are freed first.
     */
    async holdMeeting(meeting) {
      await initialize();
      await pool.query(
        `UPDATE public.tymo_quote_requests SET meeting_status = 'failed'
         WHERE meeting_status = 'holding' AND created_at < now() - interval '${staleHoldMinutes} minutes'`,
      );
      try {
        const result = await pool.query(meetingHold, meetingValues(meeting));
        return result.rowCount > 0;
      } catch (error) {
        if (slotTaken(error)) return false;
        throw error;
      }
    },
    /** A held meeting is booked with its calendar event (or a booked one gets a new Meet link). Resolves false when it isn't held or booked. */
    async confirmMeeting(id, { eventId, meetUrl }) {
      await initialize();
      const result = await pool.query(
        `UPDATE public.tymo_quote_requests SET meeting_status = 'booked', google_event_id = $2, meet_url = $3
         WHERE id = $1 AND kind = 'demo_meeting' AND meeting_status IN ('holding', 'booked')`,
        [id, eventId, meetUrl],
      );
      return result.rowCount > 0;
    },
    /** A held meeting that couldn't be booked: frees its slot. */
    async failMeeting(id) {
      await initialize();
      await pool.query(
        `UPDATE public.tymo_quote_requests SET meeting_status = 'failed'
         WHERE id = $1 AND kind = 'demo_meeting' AND meeting_status = 'holding'`,
        [id],
      );
    },
    /** One demo meeting by its request id (see meetingFromRow), or null. */
    async meetingById(id) {
      await initialize();
      const result = await pool.query(
        `SELECT ${meetingColumns} FROM public.tymo_quote_requests WHERE id = $1 AND kind = 'demo_meeting'`,
        [id],
      );
      return result.rows[0] ? meetingFromRow(result.rows[0]) : null;
    },
    /** One demo meeting by the SHA-256 (hex) of its manage token, or null. */
    async meetingByTokenHash(tokenHash) {
      await initialize();
      const result = await pool.query(
        `SELECT ${meetingColumns} FROM public.tymo_quote_requests WHERE manage_token_hash = $1 AND kind = 'demo_meeting'`,
        [tokenHash],
      );
      return result.rows[0] ? meetingFromRow(result.rows[0]) : null;
    },
    /** Cancels a booked meeting, freeing its slot. Resolves false when it wasn't booked. */
    async cancelMeeting(tokenHash) {
      await initialize();
      const result = await pool.query(
        `UPDATE public.tymo_quote_requests SET meeting_status = 'cancelled'
         WHERE manage_token_hash = $1 AND kind = 'demo_meeting' AND meeting_status = 'booked'`,
        [tokenHash],
      );
      return result.rowCount > 0;
    },
    /** Moves a booked meeting to { startsAt, endsAt }. Resolves false when that slot is taken or the meeting isn't booked. */
    async moveMeeting(tokenHash, { startsAt, endsAt }) {
      await initialize();
      // Same as holdMeeting: a hold left by a crash mustn't block a time the list shows as open.
      await pool.query(
        `UPDATE public.tymo_quote_requests SET meeting_status = 'failed'
         WHERE meeting_status = 'holding' AND created_at < now() - interval '${staleHoldMinutes} minutes'`,
      );
      try {
        const result = await pool.query(
          `UPDATE public.tymo_quote_requests SET meeting_starts_at = $2, meeting_ends_at = $3
           WHERE manage_token_hash = $1 AND kind = 'demo_meeting' AND meeting_status = 'booked'`,
          [tokenHash, startsAt, endsAt],
        );
        return result.rowCount > 0;
      } catch (error) {
        if (slotTaken(error)) return false;
        throw error;
      }
    },
    /** Held and booked meetings overlapping [fromIso, toIso): [{ startsAt, endsAt, status }]. */
    async meetingsBetween(fromIso, toIso) {
      await initialize();
      const result = await pool.query(
        `SELECT meeting_starts_at, meeting_ends_at, meeting_status FROM public.tymo_quote_requests
         WHERE meeting_starts_at < $2 AND meeting_ends_at > $1
           AND (meeting_status = 'booked'
             OR (meeting_status = 'holding' AND created_at >= now() - interval '${staleHoldMinutes} minutes'))
         ORDER BY meeting_starts_at`,
        [fromIso, toIso],
      );
      return result.rows.map((row) => ({
        startsAt: isoOrNull(row.meeting_starts_at),
        endsAt: isoOrNull(row.meeting_ends_at),
        status: row.meeting_status,
      }));
    },
    close: () => pool.end(),
  };
}

/**
 * The meeting methods of openQuoteStore, in memory, for local development
 * with the fake calendar and no TYMO_LEADS_DATABASE_URL. Rows are lost on
 * restart. `rows` is exposed for tests. now() dates stale holds.
 */
export function createMemoryMeetingStore({ now = () => new Date() } = {}) {
  const rows = new Map();
  const live = (row) => row.status === "booked"
    || (row.status === "holding" && now().getTime() - row.heldAt < staleHoldMinutes * 60_000);
  const takenBy = (startsAt, except) => [...rows.values()].some((row) =>
    row !== except && live(row) && Date.parse(row.startsAt) === Date.parse(startsAt));
  const byTokenHash = (tokenHash) => [...rows.values()].find((row) => row.tokenHash === tokenHash) ?? null;
  // A copy shaped like meetingFromRow's, without the token hash.
  const view = (row) => {
    if (!row) return null;
    const meeting = { ...row };
    delete meeting.tokenHash;
    delete meeting.heldAt;
    delete meeting.emailRecord;
    return meeting;
  };

  return {
    rows,
    initialize: async () => {},
    ready: async () => {},
    // Everything below decides synchronously, so concurrent calls can't both win a slot.
    async holdMeeting(meeting) {
      const existing = rows.get(meeting.id);
      if (existing && existing.status !== "failed") return false;
      if (takenBy(meeting.startsAt)) return false;
      const { id, name, business, email, website, offerings, bookingWorkflow, availability, pricingAndPolicies, demoPriorities, startsAt, endsAt, timeZone, tokenHash } = meeting;
      rows.set(id, {
        id, createdAt: now().toISOString(), name, business, email, website: website || null, offerings,
        bookingWorkflow: bookingWorkflow || null, availability: availability || null,
        pricingAndPolicies: pricingAndPolicies || null, demoPriorities: demoPriorities || null,
        startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString(), timeZone,
        status: "holding", eventId: null, meetUrl: null, tokenHash, heldAt: now().getTime(), emailRecord: null,
      });
      return true;
    },
    async confirmMeeting(id, { eventId, meetUrl }) {
      const row = rows.get(id);
      if (!row || !(row.status === "booked" || live(row))) return false;
      Object.assign(row, { status: "booked", eventId, meetUrl });
      return true;
    },
    async failMeeting(id) {
      const row = rows.get(id);
      if (row?.status === "holding") row.status = "failed";
    },
    async meetingById(id) {
      return view(rows.get(id));
    },
    async meetingByTokenHash(tokenHash) {
      return view(byTokenHash(tokenHash));
    },
    async cancelMeeting(tokenHash) {
      const row = byTokenHash(tokenHash);
      if (row?.status !== "booked") return false;
      row.status = "cancelled";
      return true;
    },
    async moveMeeting(tokenHash, { startsAt, endsAt }) {
      const row = byTokenHash(tokenHash);
      if (row?.status !== "booked" || takenBy(startsAt, row)) return false;
      Object.assign(row, { startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString() });
      return true;
    },
    async meetingsBetween(fromIso, toIso) {
      const from = Date.parse(fromIso);
      const to = Date.parse(toIso);
      return [...rows.values()]
        .filter((row) => live(row) && Date.parse(row.startsAt) < to && Date.parse(row.endsAt) > from)
        .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))
        .map(({ startsAt, endsAt, status }) => ({ startsAt, endsAt, status }));
    },
    async recordEmail(id, record) {
      const row = rows.get(id);
      if (row) row.emailRecord = { ...record };
    },
  };
}
