# Deploying Tymo

Tymo runs on Railway in two kinds of projects:

- **Tymo** owns everything shared: the marketing site with its private lead
  database, and the booking backend (`tymo-services` and its private
  `booking-db` Postgres). Every platform secret lives here, on
  `tymo-services` only.
- **One project per company** runs only that company's branded apps: the
  company website and the staff app. They hold no database URL and no
  provider keys. They reach the booking engine through the company API on
  `tymo-services` with their own credential
  ([docs/ARCHITECTURE.md](ARCHITECTURE.md#company-api)).

The first company project is **Advance Soccer Complex**, a prospect
proposal. Its booking data is the fictional Redbud demo tenant, with the
prospect's public profile layered on by `TYMO_FACILITY_PROFILE`.

Both projects have a `production` and a `staging` environment. A company
app always talks to the `tymo-services` of the same environment name.

## Service and data map

| Service | Before the move | After the move |
| --- | --- | --- |
| `tymo` (`apps/tymo-web`) and its `Postgres` (leads) | Tymo | Tymo (unchanged; lead data never mixes with booking data) |
| `tymo-services` (`apps/tymo-services`) | Advance Soccer Complex | Tymo |
| Booking Postgres | Advance Soccer Complex (`Postgres`) | Tymo (`booking-db-production`, `booking-db-staging`; private, no public TCP proxy) |
| `advance-web` (`apps/company-web`) | Advance Soccer Complex, with `DATABASE_URL` | Advance Soccer Complex, company API only |
| `redbud-staff` (`apps/company-services`, demo staff app) | Advance Soccer Complex, with `DATABASE_URL` | Advance Soccer Complex, company API only |
| Old `tymo-services` and `Postgres` in Advance Soccer Complex | Live | Stopped (not deleted) and kept recoverable until the founder retires them |

**Status (2026-12-01, cutover done in both environments).** Everything
below deploys from branch `tymo-backend-api` until it merges to `main`
(per-environment deploy triggers; see "Railway notes").

| Environment | Tymo `tymo-services` | Booking database | Company apps |
| --- | --- | --- | --- |
| production | `https://tymo-services-production-217cece1.up.railway.app`, cron on | `booking-db-production` (copied from the old production database, ids kept) | `advance-web` (`https://advance-soccer-complex-preview.up.railway.app`, preview) and `redbud-staff` (private, no public domain) on the company API |
| staging | `https://tymo-services-staging-da23e342.up.railway.app`, cron on | `booking-db-staging` (copied from the old staging database) | `advance-web` (`https://advance-web-staging.up.railway.app`) and `redbud-staff` (`https://redbud-staff-staging.up.railway.app`) on the company API |

The old Advance Soccer Complex `tymo-services` is stopped in both
environments (no running deployment); its last good deployments were
`ec1d5089` (production) and `00bf2943` (staging). The old `Postgres` in
each environment is untouched and still running as the recovery copy.
All booking data is synthetic demo data (Redbud and Cedar are fictional).

| Railway service | Source root | Build | Start | Readiness |
| --- | --- | --- | --- | --- |
| `tymo` | `/` | `node --check apps/tymo-web/scripts/serve.mjs` | `npm run start -w @tymo/tymo-web` | `/api/health` |
| `tymo-services` | `/` | `npm run build -w @tymo/tymo-services` | `npm run start -w @tymo/tymo-services` | `/api/health` |
| `advance-web` | `/` | `npm run build -w @tymo/company-web` | `npm run start -w @tymo/company-web` | The proposal route (`/facility/<slug>`) in production, `/facility/redbud` on staging |
| `redbud-staff` | `/` | `npm run build -w @tymo/company-services` | `npm run start -w @tymo/company-services` | `/staff/login` |

All services deploy from `LiamHoweth/tymo`. Use Railpack with Node 24
(`RAILPACK_NODE_VERSION=24`). The three Next apps install with `npm ci`
(`RAILPACK_NODE_NPM_INSTALL=npm ci`). Keep `RAILPACK_PRUNE_DEPS=false` on
`tymo-services`: its start command uses `tsx` to run `db:prepare`
(migrations, then the demo seed only when asked), and the operator
scripts below run inside its container. For Git deploys, each Next service
watches its own app, `packages/`, and the root package manifests and
TypeScript config. The marketing service watches `apps/tymo-web/` and the
root package manifests. It installs with
`npm ci --workspace @tymo/tymo-web --include-workspace-root=false --omit=dev`
and uses `RAILPACK_PRUNE_DEPS=false` because the install is already scoped.

Public domains: `tymo`, `tymo-services` (company apps in other projects
and Stripe call it over HTTPS; Railway private DNS doesn't cross
projects), and both company apps. `booking-db` and the leads `Postgres`
stay private.

## Variables

Names only. Values live in Railway variables; `.env.example` lists the
names for local development. Set every secret with
`railway variable set <NAME> --stdin` (paste it in), never on a command
line or in chat.

"both" means production and staging. Blank means the service must not
have it.

| Variable | `tymo` | `tymo-services` | `advance-web` | `redbud-staff` | Notes |
| --- | :---: | :---: | :---: | :---: | --- |
| `PORT` | both | both | both | both | `8080`, also the public domain's target port |
| `TYMO_LEADS_DATABASE_URL` | both | | | | `${{Postgres.DATABASE_URL}}` in the Tymo project |
| `DATABASE_URL` | | both | | | `${{booking-db-<env>.DATABASE_URL}}` (one database service per environment); the role must be able to `SET ROLE tymo_app` |
| `SESSION_SECRET` | both | both | both | | Separate random value per service and environment. On `advance-web` it signs its own checkout cookie |
| `CRON_SECRET` | | both | | | Protects `/api/cron/tick` |
| `TYMO_INTERNAL_CRON` | | both | | | `1` on exactly one active `tymo-services` per environment (see the cutover) |
| `TYMO_ADMIN_USER`, `TYMO_ADMIN_PASSWORD` | both | both | | | Admin console sign-in at `/admin` |
| `PAYMENTS_MODE` | | both | | | `fake` in production (the proposal), `stripe` on staging with sandbox keys. The fake-payments guard runs on `tymo-services` |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | | staging | | | Test mode only, until [PRODUCTION_READINESS.md](payments/PRODUCTION_READINESS.md) is done |
| `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | | staging | | | Inlined at **build** time; reaches browsers through `FacilityPublic.payments` from the API. Redeploy with a rebuild after changing it |
| `TYMO_FEE_BPS` | | both | | | Production default is 0 when unset |
| `TYMO_ALLOW_LIVE_PAYMENTS` | | | | | Unset everywhere for now |
| `RESEND_API_KEY`, `EMAIL_FROM` | both | both | | | `tymo` sends website request emails; `tymo-services` sends booking and sign-in emails. Company apps send none |
| `TYMO_REQUEST_COPY_TO` | | production | | | Inboxes copied on every new booking request. Moved here from the company website, where it was set but empty, so it is unset for now |
| `TYMO_QUOTE_NOTIFY_TO` | both | | | | Inboxes for new website requests |
| `TYMO_MEETING_PROVIDER` | both | | | | `google`. `fake` is for local dev and is refused under `NODE_ENV=production`; unset on Railway, the demo page says scheduling is unavailable |
| `GOOGLE_SA_CLIENT_EMAIL` | both | | | | The service account's email (`...@<project>.iam.gserviceaccount.com`) |
| `GOOGLE_SA_PRIVATE_KEY` | both | | | | Secret. The JSON key's `private_key`, set with `--stdin`; escaped `\n` is accepted |
| `TYMO_MEETING_HOST_EMAIL` | both | | | | The Workspace user the calls are with (for example `calls@your-domain`). Impersonated; organizer of every event |
| `TYMO_MEETING_CALENDAR_ID` | optional | | | | Defaults to the host's `primary` calendar |
| `TYMO_MEETING_HOST_NAME` | both | | | | The host's full name. Shown only after booking, on the confirmation and the manage page ("With …"); never with open times. Kept out of source because the repo is public |
| `TYMO_MEETING_TIME_ZONE`, `TYMO_MEETING_HOURS` | both | | | | Host zone and working hours, for example `America/Chicago` and `mon-fri 09:00-17:00` (groups allowed: `mon-thu 09:00-17:00, fri 09:00-12:00`) |
| `TYMO_MEETING_MINUTES`, `TYMO_MEETING_BUFFER`, `TYMO_MEETING_MAX_PER_DAY`, `TYMO_MEETING_NOTICE_HOURS`, `TYMO_MEETING_WINDOW_DAYS` | both | | | | Call length, buffer around busy times (minutes), calls per day, minimum notice (hours), days ahead. Planned defaults `15`, `15`, `6`, `12`, `30` |
| `TYMO_API_CLIENTS` | | both | | | JSON list of company credentials (hashes only). Managed by `issue-company-key.mjs` |
| `TYMO_API_URL` | | | both | both | Public `https://` URL of the Tymo project's `tymo-services` in the same environment |
| `TYMO_API_KEY` | | | both | both | This app's own credential, set by `issue-company-key.mjs` |
| `TYMO_SERVICES_URL` | | both | | | Its own public URL (admin links in request copies) |
| `TYMO_WEB_URL` | | both | both | both | Public Tymo website (`https://booktymo.com`) |
| `NEXT_PUBLIC_TYMO_WEB_URL` | | | both | | Build time: "Bookings by Tymo" footer link |
| `COMPANY_WEB_URL`, `COMPANY_SERVICES_URL` | | both | | | Fallbacks only. Each tenant's real URLs come from its `TYMO_API_CLIENTS` entries |
| `TYMO_PUBLIC_PREVIEW` | | | production | | `1`: sample prices and availability, checkout disabled |
| `TYMO_FACILITY_PROFILE` | | | production | | Proposal profile JSON (below) |
| `TYMO_DEMO` | | | staging | both | `advance-web`: `/` opens the Redbud demo. `redbud-staff`: one-tap demo sign-in (its credential also needs `demo`) |
| `TYMO_SEED_DEMO` | | | | | Leave unset on a `booking-db` that receives copied data; only for a fresh demo database |

Railpack variables (`RAILPACK_*`) are as described above.

### Company API credentials

One credential per company app per environment, `tymo_<id>_<secret>`.
The key goes into the app's `TYMO_API_KEY`; `tymo-services` keeps only its
sha256 in `TYMO_API_CLIENTS`, with the app kind (`web` or `staff`), the
tenant slugs it covers, the app's public URL and the `demo` flag. The URL
is where Tymo sends renters and staff for that tenant (email links,
sign-in links, Stripe return URLs).

Ids in use: `advance-web-staging`, `redbud-staff-staging`,
`advance-web-production`, `redbud-staff-production`.

Issue or rotate one (the key is never printed):

```bash
node packages/platform/scripts/issue-company-key.mjs \
  --company-project <Advance Soccer Complex project id> --service advance-web --environment staging \
  --tymo-project <Tymo project id> --tymo-service tymo-services \
  --id advance-web-staging --app web --tenants redbud \
  --url https://advance-web-staging.up.railway.app
```

Add `--demo` for `redbud-staff`. Use `--dry-run` to see the new client
list first. Both variables are staged with `--skip-deploys`: redeploy
`tymo-services` first, then the company app. Rotating replaces the
entry, so the old key stops working as soon as `tymo-services` redeploys.

**Revoke** a credential by deleting its entry from `TYMO_API_CLIENTS` on
`tymo-services` (which redeploys it). Calls with that key then get 401.

## Cutover: move the backend into the Tymo project

Do staging first, then production. One environment at a time.

1. **Backend.** In the Tymo project, add `booking-db` (Postgres, no TCP
   proxy) and `tymo-services` with the variables above. Leave
   `TYMO_INTERNAL_CRON` and `TYMO_SEED_DEMO` unset for now. Deploy. Its
   logs say "Migrations applied; 0 tenant(s) present, seed skipped." and
   `/api/health` returns `{"status":"ok"}`.
2. **Credentials.** Issue the two keys for this environment
   (`advance-web-<env>`, `redbud-staff-<env>` with `--demo`). Redeploy
   `tymo-services`.
3. **Readiness from the company project.** From the running
   `advance-web` container, check that the new backend is reachable
   across projects:

   ```bash
   railway ssh -p "Advance Soccer Complex" -s advance-web -e <env> -- \
     node -e 'fetch("https://<tymo-services domain of this environment>/api/health").then(r=>r.text()).then(console.log)'
   ```

   Expect `{"status":"ok"}`. A `POST /api/company/v1/public.getFacility`
   without a key should answer 401.
4. **Quiet window.** Pick a time with no bookings in progress. Unset
   `TYMO_INTERNAL_CRON` on the old `tymo-services` in Advance Soccer
   Complex and redeploy it, so no sweep writes during the copy.
5. **Copy the data** with `packages/db/scripts/copy-tables.cjs`. It runs
   inside a service that has `DATABASE_URL`. The script doesn't need to be
   deployed: write it into the container's `/tmp` over `railway ssh`
   (base64), then run it with `NODE_PATH=/app/node_modules`. Ids and links
   are kept.

   ```bash
   B=$(base64 -w0 packages/db/scripts/copy-tables.cjs)
   # Old database (Advance Soccer Complex). Keep the dump outside the repo: it is the backup.
   railway ssh -p <ASC project id> -s tymo-services -e <env> -- \
     sh -c "echo $B | base64 -d > /tmp/copy.cjs && NODE_PATH=/app/node_modules node /tmp/copy.cjs export" \
     </dev/null 2>/dev/null | tr -d '\r\n' > <backup dir>/booking-<env>.b64
   # New database (Tymo), migrated and unseeded. railway ssh doesn't pass
   # stdin, and one long argument fails on Windows, so upload in chunks:
   railway ssh -p <Tymo project id> -s tymo-services -e <env> -- sh -c "echo $B | base64 -d > /tmp/copy.cjs && : > /tmp/dump.b64"
   for c in $(fold -w 6000 <backup dir>/booking-<env>.b64); do
     railway ssh -p <Tymo project id> -s tymo-services -e <env> -- sh -c "printf %s $c >> /tmp/dump.b64" </dev/null
   done
   railway ssh -p <Tymo project id> -s tymo-services -e <env> -- \
     sh -c "NODE_PATH=/app/node_modules node /tmp/copy.cjs import < /tmp/dump.b64"
   ```

   `import` prints per-table counts and exits 2 if any differ. After the
   switch, run `copy-tables.cjs counts` on the old database: if it still
   equals the export, nothing was written there during the window. Also
   check foreign keys (no orphan rows, since import loads with
   `session_replication_role = replica`), row-level security and the
   `tymo_app` role on the new database.
6. **Scheduler.** Set `TYMO_INTERNAL_CRON=1` on the new `tymo-services`
   and redeploy. Exactly one scheduler per environment is active from now
   on.
7. **Switch the company apps one at a time.** Both must run a commit that
   includes the company API (fda3216 or later). For `redbud-staff`, then
   `advance-web`: set `TYMO_API_URL`, check `TYMO_API_KEY` is staged, remove
   `DATABASE_URL`, `CRON_SECRET`, `PAYMENTS_MODE`, every `STRIPE_*`
   variable, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, `TYMO_FEE_BPS`,
   `RESEND_API_KEY`, `EMAIL_FROM` and `TYMO_REQUEST_COPY_TO`, and redeploy.
   Check it (below) before the next one. Do both inside the same window:
   while only one is switched, the other still writes to the old database.
8. **Retire the old backend.** Stop the old `tymo-services` deployment in
   Advance Soccer Complex (don't delete it). Keep the old `Postgres` as it
   is: nothing writes to it any more, and it stays recoverable until the
   founder retires it.

### Checks after each switch

- `tymo-services` `/api/health` is `{"status":"ok"}` and its logs show no
  `[api] … failed` or `ignoring an invalid company client entry`.
- `redbud-staff`: `/staff/login`, demo sign-in on staging, the approval
  queue and calendar load with the copied bookings.
- `advance-web`: the proposal route in production; `/book/redbud` loads
  fields and availability (preview mode in production, checkout on
  staging).
- Company app logs show no `TYMO_API_URL and TYMO_API_KEY must be set` and
  no `Tymo services is unreachable`.

## Rollback

1. On each company app, set its deploy trigger back to
   `codex/tymo-foundation` (`deploymentTriggerUpdate`), restore
   `DATABASE_URL` as `${{Postgres.DATABASE_URL}}` (and `PAYMENTS_MODE=fake`,
   `TYMO_FEE_BPS=200`), and redeploy its **previous** deployment, from
   before the company API.
2. Restart the old `tymo-services` in Advance Soccer Complex and set
   `TYMO_INTERNAL_CRON=1` on it again.
3. Unset `TYMO_INTERNAL_CRON` on the new `tymo-services` and redeploy it.
4. Data written to `booking-db` after the cutover is only there. To keep
   it, take a fresh export of the old database first (backup), then export
   from the new `tymo-services` and run `copy-tables.cjs import --replace`
   in the old one. `--replace` wipes the target's tables first.

## Railway notes

- `railway environment edit --service-config …` can report success and
  change nothing. Use `railway api` (GraphQL) instead:
  `serviceInstanceUpdate` (start command, health check),
  `deploymentTriggerUpdate` (the branch one environment deploys),
  `serviceInstanceDeploy` with `latestCommit: true` (deploy now),
  `serviceDomainCreate` and `environmentPatchCommit` (give an existing
  service an instance in another environment).
- `railway redeploy` reuses the old deployment's settings; after changing
  a start command or variables, deploy the latest commit instead.
- `railway variable delete` stages the change; it takes effect on the
  next deploy.
- Never print environment values while checking a container (no
  `echo $VAR`, no `${VAR:-…}`): print `present`/`absent` instead. If a
  secret is ever printed, rotate it.

## Add the next company

1. Create a Railway project named after the company, with `production`
   and `staging` environments.
2. Add two services from `LiamHoweth/tymo`: `<company>-web`
   (`apps/company-web`) and `<company>-staff` (`apps/company-services`),
   with the build and start commands in the service table above and
   public domains.
3. Create the company's tenant in `booking-db` of each environment.
   There is no script for this yet; do it deliberately and record how.
4. Issue two keys per environment with `issue-company-key.mjs`
   (`--app web` and `--app staff`, `--tenants <slug>`, `--url` set to each
   app's public URL). No `--demo` for a real facility.
5. On both apps set `TYMO_API_URL`, `TYMO_WEB_URL`, and on the web app
   `SESSION_SECRET` and `NEXT_PUBLIC_TYMO_WEB_URL`. Never `TYMO_DEMO`,
   `TYMO_SEED_DEMO` or `DATABASE_URL`. Point any custom domains, then
   reissue the keys if the URLs changed (the URL lives in the client
   entry).
6. Redeploy `tymo-services`, then the two apps. Verify with the checks
   above: sign-in link arrives, booking pages load, and a credential for
   one company gets 403 on another company's slug.
7. On staging, the new facility's owner connects a sandbox account from
   staff **Settings → Connect payouts**. The shared staging backend
   already has the Stripe keys and Connect webhook. The company apps use
   their company API credentials. Verify that a test-card booking
   authorizes, staff approval captures it, and Stripe Workbench shows
   successful deliveries to the staging endpoint. See
   [Stripe setup](payments/STRIPE_SETUP.md#6-connect-a-test-facility) and
   [payment testing](payments/PAYMENT_TESTING.md).

For a separate backend stack, provision its own database, Stripe sandbox
credentials, and Connect endpoint for its staging domain. Follow
[Switching on Stripe test mode](#switching-on-stripe-test-mode).

## Review website requests

The marketing site uses `NODE_ENV=production` and initializes its request
table at startup. Everything saves to it in the **Tymo** project's lead
database: demo bookings ("Book a demo" on `/company-intake.html`, booked
through `POST /api/meetings`), legacy company intakes (`POST /api/intake`,
which no page posts to any more) and the older quote form
(`POST /api/quote`). Each row's `kind` is `demo_meeting`, `company_intake`
or `quote`. A demo row also carries the meeting time, its status
(`holding`, `booked`, `cancelled` or `failed`), the Google event id and the
Meet link. Startup adds the intake and meeting columns without touching
existing rows. Operators with Railway SSH access can review the most recent
requests from the `tymo` service shell.

```bash
npm run quotes:list -w @tymo/tymo-web -- 20
```

Signed-in staff can also read them in a browser at `/admin` on the
marketing site: a read-only list of the newest 200 requests (times in
Central) with a page per request. Demo bookings read "Demo booked" and
show the meeting time, status and Meet link. Set `TYMO_ADMIN_USER`,
`TYMO_ADMIN_PASSWORD` and a private random `SESSION_SECRET` on the `tymo`
service. Production admin sign-in stays off until all three are set; the
`admin1` / `admin1` sign-in only exists outside production. Changing the
password or secret signs everyone out.

Each new request is also emailed to the inboxes in `TYMO_QUOTE_NOTIFY_TO`,
with a link to `/admin`. A demo booking email ("Demo booked: <business>,
<day and time in the host zone>") goes out once Google confirms the event, and
lists the Meet link and each written answer under its question. Google sends
the prospect the calendar invite, and Tymo emails them a confirmation with
the same `RESEND_API_KEY` and `EMAIL_FROM` (replies go to
`TYMO_MEETING_HOST_EMAIL`). Reschedules and cancellations come from the prospect's manage link
(`/meeting/<token>`). A legacy intake email lists the name, business,
email, website and received time, then each answer; a quote email lists
the name, business, type, email, phone and notes. Sending needs
`RESEND_API_KEY` and `EMAIL_FROM` on the `tymo` service; without them the
request is still saved, the admin page shows why it wasn't emailed, and the
service logs that request emails are off. A retried form is never emailed
twice, and a failed email never fails the request.

Only share request records with authorized staff. Keep personal information
out of issues, logs, fixtures and public analytics. Reply from the approved
business inbox while requests are handled manually.

## Google Calendar and Meet setup

The demo page reads free/busy from one Workspace user's calendar (the
host) and books the call there with a Meet link. A service account with
domain-wide delegation acts as that user. It gets exactly two scopes and
no other Google access. Someone with Workspace super admin and Google
Cloud access does this once. Keys stay out of chat and out of this repo.
Console labels change; if one below doesn't match, search the console for
the setting's name.

1. **Cloud project.** In the Google Cloud console, create a project for
   the scheduler (or pick an existing Tymo project). Under **APIs &
   Services → Library**, enable the **Google Calendar API**.
2. **Service account.** Under **IAM & Admin → Service accounts**, create
   one (for example `tymo-meetings`). Grant it no project roles. On its
   **Details** tab, copy its email and its **Unique ID** (the numeric
   OAuth client ID).
3. **JSON key.** On its **Keys** tab, **Add key → Create new key → JSON**.
   Save the file outside the repo. If key creation is blocked by the
   "Disable service account key creation" organization policy, an
   organization policy admin must allow keys for this project only.
4. **Domain-wide delegation.** In the Google Admin console
   (admin.google.com), open **Security → Access and data control → API
   controls → Manage domain wide delegation → Add new**. Paste the Unique
   ID, and enter exactly these scopes, comma-separated:

   ```
   https://www.googleapis.com/auth/calendar.events,https://www.googleapis.com/auth/calendar.freebusy
   ```

   Authorize. It can take from a few minutes up to 24 hours to apply.
5. **Host user.** The host (`TYMO_MEETING_HOST_EMAIL`, for example
   `calls@your-domain`) must be a licensed Workspace user with Calendar,
   not a group or alias. Invites come from this address. In the Admin
   console, under **Apps → Google Workspace → Google Meet → Meet video
   settings**, check that video calling is on for the host's
   organizational unit, so events get a Meet link.
6. **Guests outside the domain.** Prospects are external guests. Under
   **Google Meet → Meet safety settings**, let people outside your
   organization join meetings your organization creates (including people
   without a Google account, if you want that). Invited guests then join
   directly; anyone else asks to join and the host admits them. Calendar's
   "warn when inviting external guests" setting only affects the Calendar
   web page, not the API.
7. **Railway variables.** On the `tymo` service of each environment, set
   `GOOGLE_SA_CLIENT_EMAIL`, `TYMO_MEETING_HOST_EMAIL`,
   `TYMO_MEETING_HOST_NAME` and the hours and rules from
   [Variables](#variables), then `TYMO_MEETING_PROVIDER=google`. Pipe the
   private key straight from the key file, so it is never on screen or on
   a command line:

   ```bash
   node -e 'process.stdout.write(require(process.argv[1]).private_key)' <absolute path to key>.json \
     | railway variable set GOOGLE_SA_PRIVATE_KEY --stdin -p Tymo -s tymo -e staging
   ```

   Deploy the latest commit (see [Railway notes](#railway-notes)). Then
   delete the local key file.
8. **Verify on staging.** Staging and production share the host calendar,
   so a staging booking blocks that time on both until it is cancelled.
   - `GET /api/meetings/slots?days=7` on the staging domain returns
     `"ok":true`, and no slot falls inside a busy block on the host's
     calendar. A 503 means the config or Google auth failed: the `tymo`
     logs say which. `unauthorized_client` usually means the client ID or
     scopes in step 4 don't match, or delegation hasn't applied yet.
   - Book a synthetic demo from `/company-intake.html` on a phone, with the
     fictional "Redbud Soccer Complex" and an inbox you control as the
     guest. Check that the event is on the host's calendar with a Meet
     link, the guest inbox gets Google's invite, the team gets "Demo
     booked: Redbud Soccer Complex, …", and `/admin` shows the row as
     booked.
   - From the confirmation's manage link, move the call to another time,
     then cancel it. The guest gets Google's update and cancellation, the
     event leaves the host's calendar, and `/admin` shows it as cancelled.
   - Remove the test record through the operator workflow.

To rotate the key, create a new JSON key, set `GOOGLE_SA_PRIVATE_KEY`
again, deploy, check the slots endpoint, then delete the old key on the
service account's **Keys** tab. To turn scheduling off, unset
`TYMO_MEETING_PROVIDER` and deploy: the demo page then says scheduling is
unavailable. To revoke Google access entirely, delete the delegation entry
in the Admin console.

## Facility proposal profile

Add the profile to `advance-web` with `TYMO_PUBLIC_PREVIEW=1`. The project's
public root then redirects to `/facility/<slug>`. The profile is separate
from booking data, and its links are for the prospect's current website
and rental portal. For example:

```json
{
  "slug": "example-complex",
  "name": "Example Soccer Complex",
  "location": "Example City, OK",
  "description": "Outdoor and indoor spaces for soccer.",
  "officialSiteUrl": "https://example.com/",
  "officialBookingUrl": "https://example.com/rentals",
  "address": "Example City, OK",
  "highlights": [{ "title": "Indoor turf", "description": "A covered practice space." }]
}
```

The booking URL, address, and highlights are optional. Use HTTPS links and
a slug other than `redbud`, which is reserved for the fictional demo. Set
the `advance-web` readiness path to the profile's `/facility/<slug>` route.

## Deployment checks

Use `railway status` and `railway deployment list` with the explicit project,
environment and service. Check the deployed commit and the configured
readiness path. Follow the proposal's sample booking link to `/book/redbud`
and verify that sample availability opens in preview mode. Check the
official rental link against the facility's public website. For workflow
changes, exercise full fake checkout and staff approval locally with
`npm run dev`. For the website request flow, verify `/api/health` and that
`/api/meetings/slots` returns open times, book an authorized synthetic demo
from `/company-intake.html`, confirm the calendar event, the team email and
the exact saved record through the operator workflow, then cancel the
booking from its manage link and remove that test record afterward (see
[Google Calendar and Meet setup](#google-calendar-and-meet-setup), step 8).

## Switching on Stripe test mode

The full guides live in [docs/payments/](payments/README.md):
[STRIPE_SETUP.md](payments/STRIPE_SETUP.md) (Stripe Dashboard steps),
[RAILWAY_DEPLOYMENT.md](payments/RAILWAY_DEPLOYMENT.md) (variables,
migration, environments, rollback) and
[PAYMENT_TESTING.md](payments/PAYMENT_TESTING.md) (team test session).

Stripe test mode lives on the Tymo project's **staging** `tymo-services`
only. The production proposal stays `PAYMENTS_MODE=fake`. Keys stay out of
chat and out of this repo.

The shared staging backend already has test mode configured. Use this
sequence when setting up a fresh backend or replacing its sandbox.

1. **Stripe sandbox:** open Connect and finish the platform setup
   (facility pays Stripe fees, Stripe carries losses, full Dashboard,
   branding).
2. **Keys:** Developers > API keys. Paste `sk_test_...` into
   `STRIPE_SECRET_KEY` and `pk_test_...` into
   `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` on staging `tymo-services` with
   `railway variable set <NAME> --stdin`. Live keys are refused unless
   `TYMO_ALLOW_LIVE_PAYMENTS=1`. Leave that unset. Deploy the latest
   commit and wait for `/api/health` before running the webhook script.
3. **Webhook:** an endpoint at
   `/api/stripe/webhook` on the backend's staging domain, listening to
   **events on connected accounts**, with every event in
   `STRIPE_WEBHOOK_EVENTS`. Create it in the Dashboard, or with
   `npm run stripe:webhook` inside the container
   ([STRIPE_SETUP.md](payments/STRIPE_SETUP.md#5-webhook-endpoint)). Its
   signing secret goes into `STRIPE_WEBHOOK_SECRET` on the same service.
4. **Variables:** on staging `tymo-services` set `PAYMENTS_MODE=stripe` and
   `TYMO_FEE_BPS=200`, then deploy with `serviceInstanceDeploy` and
   `latestCommit: true` as described in [Railway notes](#railway-notes).
   The build inlines the publishable key.
5. Run `npm run stripe:smoke` inside the staging
   container against an existing charge-enabled sandbox account. Check
   the staging webhook's delivery status in Stripe Workbench. After a
   domain cutover, check for retired sandbox endpoints that still receive
   events, especially `invoice.created`. Disable an obsolete destination
   after confirming its hostname is unrouted and the active endpoint is
   healthy.
6. Complete step 7 in [Add the next company](#add-the-next-company)
   for the facility being tested.

## Email

Set `RESEND_API_KEY` and `EMAIL_FROM` (a verified sending domain) on
`tymo-services` (booking emails) and `tymo` (website requests). Without
them, booking emails are written to the `email_outbox` table only, and
staff sign-in links can't reach anyone outside demo mode.
