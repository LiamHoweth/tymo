/**
 * Server-rendered HTML for the website requests admin page. No scripts.
 * Every interpolated value goes through the `html` tag, which escapes it
 * unless it is already rendered markup.
 */

class Markup {
  constructor(value) {
    this.value = value;
  }

  toString() {
    return this.value;
  }
}

const escapes = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => escapes[character]);
}

/** Markup written in this file, never visitor input. */
const raw = (value) => new Markup(value);

function interpolate(value) {
  if (value instanceof Markup) return value.value;
  if (Array.isArray(value)) return value.map(interpolate).join("");
  if (value === null || value === undefined || value === false) return "";
  return escapeHtml(value);
}

function html(strings, ...values) {
  let out = strings[0];
  values.forEach((value, index) => {
    out += interpolate(value) + strings[index + 1];
  });
  return new Markup(out);
}

const central = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

function centralParts(date) {
  return Object.fromEntries(central.formatToParts(date).map(({ type, value }) => [type, value]));
}

/**
 * "Tue, Nov 24 · 8:05 PM CT" in US Central time (CST and CDT both read CT).
 * The year is added when asked for or when it isn't the current year.
 */
export function formatReceived(value, { withYear = false, now = new Date() } = {}) {
  const date = value instanceof Date ? value : new Date(value ?? Number.NaN);
  if (Number.isNaN(date.getTime())) return "Unknown time";
  const parts = centralParts(date);
  const year = withYear || parts.year !== centralParts(now).year ? `, ${parts.year}` : "";
  return `${parts.weekday}, ${parts.month} ${parts.day}${year} · ${parts.hour}:${parts.minute} ${parts.dayPeriod} CT`;
}

/** The first ~120 characters of the notes on one line, or null when there are none. */
export function notesPreview(message, limit = 120) {
  const text = String(message ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, limit).join("").trimEnd()}…` : text;
}

/**
 * "meeting" for a demo booked with the scheduler, "demo" for a company
 * intake sent from the old "Book a demo" form, "quote" for the quote form.
 * A missing or unknown kind is a quote: rows saved before kinds existed.
 */
export function requestType(row) {
  if (row?.kind === "demo_meeting") return "meeting";
  return row?.kind === "company_intake" ? "demo" : "quote";
}

const typeNames = { meeting: "Demo booked", demo: "Demo request", quote: "Quote request" };
const typeLabel = (row) => typeNames[requestType(row)];
const isMeeting = (row) => requestType(row) === "meeting";
/** Booked demos and demo requests both carry the intake's answers and no phone. */
const isDemo = (row) => requestType(row) !== "quote";

/**
 * A booked demo's state, for people: a status word, a tone for its square
 * marker, and one sentence. Reads meeting_status.
 */
export function meetingStatus(row) {
  switch (row.meeting_status) {
    case "booked":
      return { label: "Booked", tone: "ok", detail: "On the host's Google Calendar, with the invite sent." };
    case "holding":
      return { label: "Booking in progress", tone: "warn", detail: "The time is held while Google Calendar confirms it." };
    case "cancelled":
      return { label: "Cancelled", tone: "muted", detail: "Cancelled from the booking's manage page. The time is open again." };
    case "failed":
      return { label: "Didn't go through", tone: "danger", detail: "Google Calendar couldn't confirm it, so the time was freed and nothing was sent." };
    default:
      return { label: "Unknown", tone: "muted", detail: "This booking has no recorded state." };
  }
}

/** "Tue, Dec 8 · 2:00 PM CT": when a booked demo starts, in Central time. */
const meetingTime = (row, options) => formatReceived(row.meeting_starts_at, options);

/** The intake's questions, in the order and words the form asks them. The first two are required there. */
const intakeQuestions = [
  { key: "offerings", label: "What can a customer book?", required: true },
  { key: "booking_workflow", label: "How does a booking come in today?", required: true },
  { key: "availability", label: "Hours and availability" },
  { key: "pricing_and_policies", label: "Pricing and policies" },
  { key: "demo_priorities", label: "What would you like to see in your demo?" },
];

const isBlank = (value) => !String(value ?? "").trim();

/**
 * Where a website typed into the intake should link, or null when it
 * shouldn't be a link. Without a scheme it gets https:// ("example.test:8080"
 * is a port, not a scheme). Only http and https ever link.
 */
export function websiteHref(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const hasScheme = /^[a-z][a-z\d+.-]*:(?!\d)/i.test(text);
  let url;
  try {
    url = new URL(hasScheme ? text : `https://${text}`);
  } catch {
    return null;
  }
  return (url.protocol === "https:" || url.protocol === "http:") && url.hostname ? url.href : null;
}

const telHref = (phone) => `tel:${String(phone).split(/[x#]/i, 1)[0].replace(/[^\d+]/g, "")}`;
const requestId = (row) => encodeURIComponent(String(row.id).toLowerCase());
const requestHref = (row) => `/admin/requests/${requestId(row)}`;
/** type: the list's type filter, kept while picking requests from it. */
const selectHref = (row, type) => `/admin?${type ? `type=${type}&` : ""}request=${requestId(row)}`;

/**
 * How the request email went, for people: a status word, a tone for its
 * square marker, and one sentence. Reads the email_* columns quote-store.mjs
 * records after each request.
 */
export function emailStatus(row) {
  if (!row.email_status && isMeeting(row) && row.meeting_status !== "booked") {
    return { label: "Not sent", tone: "muted", detail: "Only confirmed bookings are emailed to the team." };
  }
  const at = row.email_at ? formatReceived(row.email_at) : null;
  const to = row.email_to || null;
  switch (row.email_status) {
    case "sent":
      return { label: "Sent", tone: "ok", detail: `Sent to ${to ?? "the team inbox"}${at ? ` · ${at}` : ""}.` };
    case "not_sent":
      return {
        label: "Not sent",
        tone: "warn",
        detail: row.email_detail === "no_inbox"
          ? "No inbox is set, so this wasn't emailed. Add TYMO_QUOTE_NOTIFY_TO on the Tymo website service."
          : `The email service isn't set up yet, so this wasn't emailed${to ? ` to ${to}` : ""}. Add RESEND_API_KEY on the Tymo website service.`,
      };
    case "failed": {
      const code = /^status_(\d{3})$/.exec(row.email_detail ?? "")?.[1];
      const why = code ? `Resend refused it (status ${code}).` : row.email_detail === "network" ? "Couldn't reach Resend." : "Sending failed.";
      return { label: "Failed", tone: "danger", detail: `${why}${to ? ` It was going to ${to}.` : ""}${at ? ` Tried ${at}.` : ""}` };
    }
    default:
      return { label: "Not recorded", tone: "muted", detail: "This request came in before email tracking was added." };
  }
}

function statusMark(status) {
  return html`<span class="status"><span class="mark mark-${status.tone}" aria-hidden="true"></span>${status.label}</span>`;
}

/** Date and time stay on their own lines when a narrow column wraps. */
function receivedText(value, options) {
  const [date, time] = formatReceived(value, options).split(" · ");
  return time ? html`<span class="nowrap">${date}</span> · <span class="nowrap">${time}</span>` : date;
}

const styles = `
:root{--ink:#000924;--ink-2:#0b1530;--paper:#f3f5f9;--card:#fff;--line:#dfe4ec;--text:#0b1222;--muted:#586274;--accent:#d00b2b;--danger:#b4232f;color-scheme:light}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--paper);color:var(--text);font:400 14px/20px "DM Sans",system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
h1,h2,p,dl,dd,ul,form{margin:0}
ul{padding:0;list-style:none}
a{color:inherit}
button,input{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
code{font-weight:600}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.nowrap{white-space:nowrap}
.muted{color:var(--muted)}
.skip{position:absolute;left:16px;top:6px;z-index:10;display:inline-flex;align-items:center;min-height:44px;padding:0 16px;background:var(--card);border:1px solid var(--line);font-weight:600;transform:translateY(-200%)}
.skip:focus{transform:none}
.bar{background:var(--ink);color:#fff}
.bar-inner{display:flex;flex-wrap:wrap;align-items:stretch;max-width:1200px;margin:0 auto;padding:0 16px}
.brand{display:flex;flex-shrink:0;align-items:center;gap:12px;height:56px;text-decoration:none}
.wordmark{font-weight:800;font-size:17px;letter-spacing:.16em;text-transform:uppercase}
.brand-rule{width:1px;height:20px;background:rgba(255,255,255,.25)}
.brand-label{font-size:15px;font-weight:600}
.nav{order:3;flex:0 0 calc(100% + 32px);margin:0 -16px;border-top:1px solid rgba(255,255,255,.15)}
.nav ul{display:flex;height:100%}
.nav li{display:flex;flex:1}
.nav a{display:flex;flex:1;align-items:center;justify-content:center;min-height:44px;padding:0 16px;border-bottom:2px solid transparent;color:rgba(255,255,255,.7);font-weight:500;text-decoration:none}
.nav a:hover{color:#fff}
.nav a[aria-current]{border-bottom-color:var(--accent);color:#fff}
.account{display:flex;align-items:center;gap:12px;min-width:0;margin-left:auto;padding-left:12px}
.account-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;color:rgba(255,255,255,.75)}
.account form{flex-shrink:0}
.signout{display:inline-flex;align-items:center;min-height:44px;padding:0 12px;border:1px solid rgba(255,255,255,.3);border-radius:0;background:transparent;color:#fff;font-size:13px;font-weight:600;cursor:pointer}
.signout:hover{border-color:#fff;background:rgba(255,255,255,.1)}
main{flex:1}
.frame{width:100%;max-width:1200px;margin:0 auto;padding:24px 16px}
.page-head{margin-bottom:24px}
h1{font-size:22px;line-height:28px;font-weight:600;letter-spacing:-.01em;overflow-wrap:anywhere}
.lede{margin-top:4px;color:var(--muted)}
.count{margin-bottom:12px;font-size:13px;color:var(--muted)}
.back{display:inline-flex;align-items:center;gap:6px;min-height:44px;margin:0 0 8px -4px;padding:0 4px;color:var(--muted);font-weight:500;text-decoration:none}
.back:hover{color:var(--text)}
.note{margin-bottom:16px;padding:12px 16px;border:1px solid var(--line);border-left:2px solid var(--muted);background:var(--card)}
.note-error{border-left-color:var(--danger)}
.empty{padding:40px 16px;border:1px solid var(--line);background:var(--card);text-align:center}
.empty-title{font-size:15px;line-height:20px;font-weight:600;letter-spacing:0}
.empty-body{max-width:28rem;margin:4px auto 0;color:var(--muted)}
.empty-action{display:flex;justify-content:center;margin-top:16px}
.button{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:0 16px;border:1px solid var(--line);border-radius:0;background:var(--card);color:var(--text);font-weight:600;text-decoration:none;cursor:pointer}
.button:hover{border-color:var(--text)}
.button-primary{border-color:var(--ink);background:var(--ink);color:#fff}
.button-primary:hover{border-color:var(--ink-2);background:var(--ink-2)}
.button-block{width:100%}
.tap{display:inline-flex;align-items:flex-start;min-height:44px;padding:12px 0}
.link{text-decoration:underline;text-decoration-color:var(--line);text-underline-offset:4px}
.link:hover{text-decoration-color:var(--text)}
.row-link{font-weight:600;text-decoration:none}
.row-link:hover{text-decoration:underline;text-underline-offset:4px}
.strong{display:block;font-weight:500}
.sub{display:block;font-size:13px;color:var(--muted)}
.contact{display:flex;flex-direction:column;align-items:flex-start;min-width:0}
.contact .tap{display:flex;max-width:100%;overflow-wrap:anywhere}
.contact .muted{display:block}
.cards{display:flex;flex-direction:column;gap:8px}
.card{position:relative;padding:0 16px 12px;border:1px solid var(--line);background:var(--card)}
.card:has(.row-link:focus-visible){border-color:var(--accent)}
.card .row-link{display:flex;min-height:44px;align-items:center;font-size:15px;overflow-wrap:anywhere}
.card .row-link::after{content:"";position:absolute;inset:0}
.card .contact a{position:relative;z-index:1}
.lines{display:grid;grid-template-columns:6.5rem minmax(0,1fr);column-gap:12px}
.lines dt,.lines dd{padding:6px 0}
.lines dt{color:var(--muted)}
.lines dd{min-width:0;overflow-wrap:anywhere}
.lines .tap-label{padding-top:12px}
.lines .contact{padding:0}
.panel{border:1px solid var(--line);background:var(--card)}
.panel-head{padding:12px 16px;border-bottom:1px solid var(--line)}
.panel-head h2{font-size:15px;line-height:20px;font-weight:600}
.details > div{display:grid;grid-template-columns:minmax(7rem,38%) minmax(0,1fr);gap:12px;padding:0 16px;border-top:1px solid var(--line)}
.details > div:first-child{border-top:0}
.details dt,.details dd{padding:12px 0}
.details dt{color:var(--muted)}
.details dd{min-width:0;overflow-wrap:anywhere}
.details .has-tap{padding:0}
.details .has-tap .tap{max-width:100%}
.details .notes{white-space:pre-wrap}
.status{display:inline-flex;align-items:center;gap:8px;font-weight:500;color:var(--text)}
.mark{flex:none;width:8px;height:8px;background:var(--muted)}
.mark-ok{background:#12804a}
.mark-warn{background:#a8670d}
.mark-danger{background:var(--danger)}
.inbox{display:none}
.picks{border:1px solid var(--line);background:var(--card)}
.picks li+li{border-top:1px solid var(--line)}
.pick{display:flex;flex-direction:column;gap:4px;min-height:44px;padding:12px 16px 12px 14px;border-left:2px solid transparent;text-decoration:none}
.pick:hover{background:var(--paper)}
.pick[aria-current]{border-left-color:var(--accent);background:#eaeef5}
.pick-top{display:flex;align-items:baseline;justify-content:space-between;gap:12px;min-width:0}
.pick-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.pick-time{flex:none;font-size:12px;color:var(--muted)}
.pick-sub,.pick-notes{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.pick-sub{color:var(--muted)}
.pick-email{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--muted)}
.pick-email .status{font-weight:500}
.kind{display:block;font-size:11px;line-height:16px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.kind-demo,.kind-meeting{color:var(--text)}
.card .kind{padding-top:12px}
.filter{margin-bottom:16px}
.filter ul{display:flex;border:1px solid var(--line);background:var(--card)}
.filter li{flex:1 1 auto;min-width:0}
.filter li+li{border-left:1px solid var(--line)}
.filter-link{display:flex;align-items:center;justify-content:center;min-height:44px;padding:0 12px;color:var(--muted);font-weight:500;text-decoration:none;white-space:nowrap}
.filter-link:hover{background:var(--paper);color:var(--text)}
.filter-link[aria-current]{background:var(--ink);color:#fff}
.selected{position:sticky;top:16px;max-height:calc(100vh - 32px);overflow-y:auto}
.answer+.answer{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}
.answer-label{margin:0 0 4px;font-size:13px;line-height:18px;font-weight:600}
.selected-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:16px;border-bottom:1px solid var(--line)}
.selected-head h2{font-size:18px;line-height:24px;font-weight:600;overflow-wrap:anywhere}
.selected-head .lede{margin-top:2px}
.section{padding:16px;border-top:1px solid var(--line)}
.section:first-child{border-top:0}
.section-label{margin-bottom:8px;font-size:12px;line-height:16px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.notes-full{font-size:15px;line-height:22px;white-space:pre-wrap;overflow-wrap:anywhere}
.email-detail{margin-top:6px;color:var(--muted);overflow-wrap:anywhere}
.section .details > div{padding:0}
.stack{display:flex;flex-direction:column;gap:16px}
.login{display:flex;flex:1;justify-content:center;padding:40px 16px}
.login-panel{align-self:flex-start;width:100%;max-width:24rem;border:1px solid var(--line);background:var(--card)}
.login-head{padding:16px 20px;border-bottom:1px solid var(--line)}
.login-body{padding:20px}
.form{display:flex;flex-direction:column;gap:16px}
label{display:block;margin-bottom:4px;font-weight:500}
.input{display:block;width:100%;height:44px;padding:0 12px;border:1px solid var(--line);border-radius:0;background:var(--card);font-size:16px}
.input:hover{border-color:var(--muted)}
.input[aria-invalid="true"]{border-color:var(--danger)}
.form-error{padding-left:12px;border-left:2px solid var(--danger);color:var(--danger);font-weight:500}
@media (min-width:768px){
.bar-inner{flex-wrap:nowrap;height:56px;padding:0 24px}
.brand{height:auto}
.nav{order:0;flex:none;margin:0 0 0 32px;border-top:0}
.nav li{flex:none}
.frame{padding:32px 24px}
h1{font-size:24px;line-height:30px}
.login{padding:80px 24px}
.filter ul{display:inline-flex}
.filter li{flex:none}
.filter-link{padding:0 16px}
}
@media (min-width:960px){
.cards{display:none}
.inbox{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);gap:16px;align-items:start}
}
`;

const backIcon = raw(
  '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square"/></svg>',
);

/** current: "page" on the list, "true" on pages inside it. */
function topBar(user, current) {
  const account = user
    ? html`<nav class="nav" aria-label="Admin"><ul><li><a href="/admin"${raw(current ? ` aria-current="${current}"` : "")}>Website requests</a></li></ul></nav>
<div class="account"><span class="account-name"><span class="sr-only">Signed in as </span>${user}</span><form method="post" action="/admin/logout"><button type="submit" class="signout">Sign out</button></form></div>`
    : "";
  return html`<header class="bar"><div class="bar-inner">
<a class="brand" href="/admin"><span class="wordmark">Tymo</span><span class="brand-rule" aria-hidden="true"></span><span class="brand-label">Admin</span></a>
${account}
</div></header>`;
}

function page({ title, user = null, current = "true", body }) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title} · Tymo admin</title>
<link rel="stylesheet" href="/fonts.css">
<style>${raw(styles)}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
${topBar(user, current)}
<main id="main">
${body}
</main>
</body>
</html>
`.toString();
}

function emptyBlock({ title, body, heading = false, action = null }) {
  const titleMarkup = heading ? html`<h1 class="empty-title">${title}</h1>` : html`<p class="empty-title">${title}</p>`;
  return html`<div class="empty">${titleMarkup}<p class="empty-body">${body}</p>${
    action ? html`<div class="empty-action"><a class="button" href="${action.href}">${action.label}</a></div>` : ""
  }</div>`;
}

const notConnected = html`<div class="note" role="status">The request database isn't connected. Set <code>TYMO_LEADS_DATABASE_URL</code>.</div>`;

export function renderLoginPage({ enabled, user = "", error = null, invalid = false }) {
  const described = error ? ' aria-describedby="admin-signin-error"' : "";
  const invalidAttribute = invalid ? ' aria-invalid="true"' : "";
  const content = enabled
    ? html`<form class="form" method="post" action="/admin/login">
<div><label for="admin-user">Username</label><input class="input" id="admin-user" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required value="${user}"${raw(invalidAttribute + described)}></div>
<div><label for="admin-password">Password</label><input class="input" id="admin-password" name="password" type="password" autocomplete="current-password" required${raw(invalidAttribute + described + (invalid ? " autofocus" : ""))}></div>
<p id="admin-signin-error" class="${error ? "form-error" : "sr-only"}" aria-live="polite">${error}</p>
<button type="submit" class="button button-primary button-block">Sign in</button>
</form>`
    : html`<div class="note" role="status">Admin sign-in is off on this server. Set <code>TYMO_ADMIN_USER</code>, <code>TYMO_ADMIN_PASSWORD</code> and <code>SESSION_SECRET</code> on the Tymo website service.</div>`;

  return page({
    title: "Sign in",
    body: html`<div class="login"><section class="login-panel" aria-labelledby="login-title">
<div class="login-head"><h1 id="login-title">Sign in</h1><p class="lede">For the Tymo team. A read-only view of requests sent from the website.</p></div>
<div class="login-body">${content}</div>
</section></div>`,
  });
}

const noNotes = html`<span class="muted">No notes</span>`;
const noAnswer = html`<span class="muted">No answer</span>`;

const kindClass = (row) => `kind kind-${requestType(row)}`;

/** Demo requests have no phone, so only a quote says "No phone". */
function contactLines(row) {
  const phone = row.phone
    ? html`<a class="tap link" href="${telHref(row.phone)}">${row.phone}</a>`
    : isDemo(row) ? "" : html`<span class="muted">No phone</span>`;
  return html`<a class="tap link" href="mailto:${row.email}">${row.email}</a>${phone}`;
}

function requestCards(rows, now) {
  return html`<ul class="cards">${rows.map((row) => {
    const demo = isDemo(row);
    return html`
<li class="card"><p class="${kindClass(row)}">${typeLabel(row)}</p><a class="row-link" href="${requestHref(row)}">${row.name}</a>
<dl class="lines">
${isMeeting(row)
    ? html`<dt>Meeting</dt><dd>${receivedText(row.meeting_starts_at, { now })}</dd>
<dt>Status</dt><dd>${statusMark(meetingStatus(row))}</dd>
${row.meet_url ? html`<dt class="tap-label">Meet</dt><dd class="contact">${meetLink(row)}</dd>` : ""}`
    : html`<dt>Received</dt><dd>${receivedText(row.created_at, { now })}</dd>`}
<dt>Business</dt><dd><span class="strong">${row.business}</span>${demo ? "" : html`<span class="sub">${row.business_type}</span>`}</dd>
<dt class="tap-label">Contact</dt><dd class="contact">${contactLines(row)}</dd>
${demo
    ? html`<dt>Books</dt><dd>${notesPreview(row.offerings) ?? noAnswer}</dd>`
    : html`<dt>Notes</dt><dd>${notesPreview(row.message) ?? noNotes}</dd>`}
<dt>Team email</dt><dd>${statusMark(emailStatus(row))}</dd>
</dl></li>`;
  })}
</ul>`;
}

function detailItem(label, value, className = "") {
  return html`<div><dt>${label}</dt><dd${raw(className ? ` class="${className}"` : "")}>${value}</dd></div>`;
}

/** The Meet link, shown as its address; only https://meet.google.com links are made clickable. */
function meetLink(row) {
  const url = String(row.meet_url ?? "");
  return /^https:\/\/meet\.google\.com\//.test(url)
    ? html`<a class="tap link" href="${url}" rel="external noreferrer">${url}</a>`
    : html`<span>${url}</span>`;
}

const emailItem = (row) => detailItem("Email", html`<a class="tap link" href="mailto:${row.email}">${row.email}</a>`, "has-tap");
const phoneItem = (row) => detailItem("Phone", html`<a class="tap link" href="${telHref(row.phone)}">${row.phone}</a>`, "has-tap");
const receivedItem = (row) => detailItem("Received", formatReceived(row.created_at, { withYear: true }));
const idItem = (row) => detailItem("Request ID", html`<span class="mono">${row.id}</span>`);

/** Shown as typed; linked only when websiteHref allows it. */
function websiteItem(row) {
  if (isBlank(row.website)) return detailItem("Website", "No website", "muted");
  const href = websiteHref(row.website);
  return href
    ? detailItem("Website", html`<a class="tap link" href="${href}" rel="external noreferrer">${row.website}</a>`, "has-tap")
    : detailItem("Website", row.website);
}

/** One block per question the visitor answered. Blank optional answers are left out. */
function answerBlocks(row) {
  const questions = isMeeting(row)
    ? intakeQuestions.map((question) => (question.key === "offerings"
      ? { ...question, label: "What do people book with you?" }
      : { ...question, required: false }))
    : intakeQuestions;
  return questions
    .filter(({ key, required }) => required || !isBlank(row[key]))
    .map(({ key, label }) => html`<div class="answer"><h4 class="answer-label">${label}</h4>${
      isBlank(row[key]) ? html`<p>${noAnswer}</p>` : html`<p class="notes-full">${row[key]}</p>`
    }</div>`);
}

/**
 * Everything about one request, in reading order: what they wrote (notes,
 * or a demo request's answers), the team email, then contact and request
 * details. Shared by the inbox panel and the page.
 */
function requestSections(row) {
  const status = emailStatus(row);
  const email = html`<div class="section"><h3 class="section-label">Email to the team</h3>${statusMark(status)}<p class="email-detail">${status.detail}</p></div>`;
  if (isDemo(row)) {
    const meeting = isMeeting(row) ? meetingStatus(row) : null;
    const meetingSection = meeting
      ? html`<div class="section"><h3 class="section-label">Meeting</h3><dl class="details">
${detailItem("When", formatReceived(row.meeting_starts_at, { withYear: true }))}
${detailItem("Status", html`${statusMark(meeting)}<p class="email-detail">${meeting.detail}</p>`)}
${row.meet_url ? detailItem("Google Meet", meetLink(row), "has-tap") : detailItem("Google Meet", "No Meet link", "muted")}
${row.meeting_time_zone ? detailItem("Their time zone", row.meeting_time_zone) : ""}
</dl></div>
`
      : "";
    return html`${meetingSection}<div class="section"><h3 class="section-label">Answers</h3>${answerBlocks(row)}</div>
${email}
<div class="section"><h3 class="section-label">Contact</h3><dl class="details">
${detailItem("Name", row.name)}
${emailItem(row)}
${row.phone ? phoneItem(row) : ""}
${websiteItem(row)}
</dl></div>
<div class="section"><h3 class="section-label">Request</h3><dl class="details">
${detailItem("Business", row.business)}
${detailItem("Type", typeLabel(row))}
${receivedItem(row)}
${idItem(row)}
</dl></div>`;
  }
  return html`<div class="section"><h3 class="section-label">Notes</h3>${
    row.message ? html`<p class="notes-full">${row.message}</p>` : html`<p class="muted">No notes</p>`
  }</div>
${email}
<div class="section"><h3 class="section-label">Contact</h3><dl class="details">
${detailItem("Name", row.name)}
${emailItem(row)}
${row.phone ? phoneItem(row) : detailItem("Phone", "No phone", "muted")}
</dl></div>
<div class="section"><h3 class="section-label">Request</h3><dl class="details">
${detailItem("Business", row.business)}
${detailItem("Business type", row.business_type)}
${receivedItem(row)}
${idItem(row)}
</dl></div>`;
}

/** "Demo request · From Riley Sample · Tue, Nov 24, 2026 · 9:40 AM CT" */
const fromLine = (row) => html`${typeLabel(row)} · From ${row.name} · ${formatReceived(row.created_at, { withYear: true })}`;

/** Wide screens: every request is a selectable row; the selected one opens beside the list. */
function requestInbox(rows, selected, now, type) {
  const selectedId = selected ? String(selected.id).toLowerCase() : null;
  return html`<div class="inbox">
<nav class="picks" aria-label="Requests"><ul>${rows.map((row) => {
    const current = String(row.id).toLowerCase() === selectedId;
    const demo = isDemo(row);
    return html`
<li><a class="pick" href="${selectHref(row, type)}"${raw(current ? ' aria-current="true"' : "")}>
<span class="${kindClass(row)}">${typeLabel(row)}</span>
<span class="pick-top"><span class="pick-name">${row.name}</span><span class="pick-time">${isMeeting(row) ? meetingTime(row, { now }) : formatReceived(row.created_at, { now })}</span></span>
<span class="pick-sub">${isMeeting(row) ? html`${row.business} · ${meetingStatus(row).label}` : demo ? row.business : html`${row.business} · ${row.business_type}`}</span>
<span class="pick-notes">${demo ? notesPreview(row.offerings, 90) ?? noAnswer : notesPreview(row.message, 90) ?? noNotes}</span>
<span class="pick-email">Team email ${statusMark(emailStatus(row))}</span>
</a></li>`;
  })}
</ul></nav>
${selected
    ? html`<section class="panel selected" aria-labelledby="selected-title" tabindex="0">
<div class="selected-head"><div><h2 id="selected-title">${selected.business}</h2><p class="lede">${fromLine(selected)}</p></div>
<a class="button" href="${requestHref(selected)}">Open as page</a></div>
${requestSections(selected)}
</section>`
    : ""}
</div>`;
}

const typeFilters = [
  { type: null, label: "All", href: "/admin" },
  { type: "meeting", label: "Upcoming demos", href: "/admin?type=meeting" },
  { type: "demo", label: "Demo requests", href: "/admin?type=demo" },
  { type: "quote", label: "Quote requests", href: "/admin?type=quote" },
];
/** Each filter's words: its page title, one row's noun, and its empty state. */
const filterWords = {
  meeting: { title: "Upcoming demos", noun: "upcoming demo", plural: "upcoming demos", empty: "Demos booked from the Tymo website show up here until they start." },
  demo: { title: "Demo requests", noun: "demo request", plural: "demo requests", empty: "Demo requests sent from the Tymo website show up here." },
  quote: { title: "Quote requests", noun: "quote request", plural: "quote requests", empty: "Quote requests sent from the Tymo website show up here." },
};

/** ?type=meeting: booked demos that haven't started, soonest first. Other types: rows of that type, newest first. */
function filterRows(rows, type, now) {
  if (type !== "meeting") return rows.filter((row) => requestType(row) === type);
  return rows
    .filter((row) => isMeeting(row) && row.meeting_status === "booked" && new Date(row.meeting_starts_at) >= now)
    .sort((a, b) => new Date(a.meeting_starts_at) - new Date(b.meeting_starts_at));
}

function typeFilter(type) {
  return html`<nav class="filter" aria-label="Request type"><ul>${typeFilters.map((filter) => html`<li><a class="filter-link" href="${filter.href}"${
    raw(filter.type === type ? ' aria-current="page"' : "")
  }>${filter.label}</a></li>`)}</ul></nav>`;
}

/** "1 request", "3 demo requests", "2 upcoming demos". */
function countText(count, type) {
  const noun = type ? filterWords[type].noun : "request";
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * problem: "unconnected" when there is no database, "error" when it couldn't be read.
 * selected: the request shown beside the list (defaults to the newest shown); missing: the asked-for one wasn't found.
 * type: "meeting" lists upcoming booked demos, "demo" or "quote" only that type of request; null lists every request.
 */
export function renderListPage({
  user,
  rows = [],
  truncated = false,
  problem = null,
  now = new Date(),
  selected = null,
  missing = false,
  type = null,
}) {
  const listType = Object.hasOwn(filterWords, type ?? "") ? type : null;
  let content;
  if (problem === "unconnected") {
    content = notConnected;
  } else if (problem === "error") {
    content = html`<div class="note note-error" role="alert">Couldn't load requests right now. Reload to try again.</div>`;
  } else if (rows.length === 0) {
    content = emptyBlock({
      title: "No requests yet",
      body: "Demo requests and quote requests sent from the Tymo website show up here.",
    });
  } else {
    const shown = listType ? filterRows(rows, listType, now) : rows;
    const plural = listType ? filterWords[listType].plural : "requests";
    const notFound = missing
      ? html`<div class="note" role="status">That request wasn't found, so the newest one is open.</div>`
      : "";
    if (shown.length === 0) {
      content = html`${typeFilter(listType)}${emptyBlock({
        title: `No ${plural}`,
        body: truncated
          ? `None of the newest ${rows.length} requests are ${plural}.`
          : filterWords[listType].empty,
      })}`;
    } else {
      let count = html`<p class="count">${countText(shown.length, listType)}</p>`;
      if (truncated) {
        const showing = listType ? `Showing ${plural} from the newest ${rows.length}.` : `Showing the newest ${rows.length}.`;
        count = html`<div class="note" role="status">${showing}</div>`;
      }
      content = html`${typeFilter(listType)}${notFound}${count}${requestCards(shown, now)}${
        requestInbox(shown, selected ?? shown[0], now, listType)
      }`;
    }
  }

  return page({
    title: listType ? filterWords[listType].title : "Website requests",
    user,
    // The filter links mark the exact list; the nav link marks the section.
    current: listType ? "true" : "page",
    body: html`<div class="frame">
<header class="page-head"><h1>Website requests</h1><p class="lede">Sent from the Tymo website: booked demos, demo requests and quote requests. Times are Central (CT).</p></header>
${content}
</div>`,
  });
}

const backLink = html`<a class="back" href="/admin">${backIcon}All requests</a>`;

/** problem: "unconnected" or "error" instead of a row. */
export function renderDetailPage({ user, row = null, problem = null }) {
  if (!row) {
    const message = problem === "unconnected"
      ? notConnected
      : html`<div class="note note-error" role="alert">Couldn't load this request right now. Reload to try again.</div>`;
    return page({
      title: "Request",
      user,
      body: html`<div class="frame"><header class="page-head">${backLink}<h1>Request</h1></header>${message}</div>`,
    });
  }

  return page({
    title: typeLabel(row),
    user,
    body: html`<div class="frame">
<header class="page-head">${backLink}<h1>${row.business}</h1><p class="lede">${fromLine(row)}</p></header>
<section class="panel" aria-label="Request">
${requestSections(row)}
</section>
</div>`,
  });
}

/** kind: "request" for an unknown request ID, otherwise any other missing admin page. */
export function renderNotFoundPage({ user, kind = "page" }) {
  const request = kind === "request";
  return page({
    title: request ? "Request not found" : "Page not found",
    user,
    body: html`<div class="frame">${emptyBlock({
      heading: true,
      title: request ? "Request not found" : "Page not found",
      body: request
        ? "No request has that ID. Check the link, or find the request in Website requests."
        : "There's no admin page at this address.",
      action: { href: "/admin", label: "All requests" },
    })}</div>`,
  });
}

/** A short full-page message (wrong method, refused form, unexpected error). */
export function renderMessagePage({ user = null, title, message }) {
  return page({
    title,
    user,
    body: html`<div class="frame">${emptyBlock({ heading: true, title, body: message, action: { href: "/admin", label: "Website requests" } })}</div>`,
  });
}
