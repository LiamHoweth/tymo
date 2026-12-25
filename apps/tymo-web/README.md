# Tymo website

Tymo's marketing site uses HTML, CSS and JavaScript with self-hosted fonts
and photos. Its Node HTTP server serves the site and handles website
requests: demo bookings, legacy company intakes and quote requests.

- Preview locally: `npm run dev -w @tymo/tymo-web` (or `npm run dev` at the repo root), then open http://localhost:3003.
- `/company-intake.html` ("Book a demo"; `/demo` and `/company-intake` redirect there) books a 15-minute Google Meet call. `GET /api/meetings/slots?from=YYYY-MM-DD&days=N` lists open times from the host's Google Calendar and our own rules. `POST /api/meetings` books one, from the page's script or a native form post (without JavaScript the server renders the next five open days as radio buttons). Google sends the prospect the calendar invite. Each served page carries a fresh `_request_id`, so a retried booking is saved once.
- `/meeting/<token>` is the prospect's manage page, linked from the confirmation and the invite. It calls `GET /api/meetings/<token>`, and `POST /api/meetings/<token>` with `action=move&slot_start=<iso>` or `action=cancel`. Only the token's SHA-256 is stored.
- Locally, with no `TYMO_MEETING_PROVIDER` and no `TYMO_LEADS_DATABASE_URL`, the scheduler uses the `fake` provider (generated busy times, a placeholder Meet link, no network) and an in-memory meeting store, so a booking can be clicked through end to end. Those bookings are gone on restart. Production refuses `fake`; on Railway, scheduling stays unavailable (503) until `TYMO_MEETING_PROVIDER=google` and the `GOOGLE_SA_*` variables are set (see [the deployment guide](../../docs/DEPLOY.md#google-calendar-and-meet-setup)).
- `/pricing.html` lists the four plans and the full feature comparison (`/pricing` redirects there). Its styles are in `pricing.css`; keep its prices in step with the FAQ's "How much does it cost?" answer.
- `POST /api/intake` is legacy: no page posts to it any more, but it still accepts in-flight company intake posts. `POST /api/quote` still accepts the older quote form fields.
- All three save to the `tymo_quote_requests` table in the database configured by `TYMO_LEADS_DATABASE_URL` (`kind` is `demo_meeting`, `company_intake` or `quote`). Each new request is emailed to `TYMO_QUOTE_NOTIFY_TO` when `RESEND_API_KEY` and `EMAIL_FROM` are set (`scripts/quote-notify.mjs`), and the outcome is recorded on the request. A demo booking is emailed to the team only after Google confirms it.
- `/admin` is a read-only list of website requests for signed-in staff, with a page per request. Demo bookings show the meeting time, status and Meet link. Locally sign in with `admin1` / `admin1`. Production needs `TYMO_ADMIN_USER`, `TYMO_ADMIN_PASSWORD` and `SESSION_SECRET`, or admin sign-in stays off.
- Run `npm run start -w @tymo/tymo-web` from the repository root on Railway. The server uses `PORT` and reports database readiness at `/api/health`.
- For deployment and operator access, see [the deployment guide](../../docs/DEPLOY.md).
