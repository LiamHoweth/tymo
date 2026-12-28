/**
 * The confirmation email to the person who booked a demo, sent right after
 * booking through Resend. The team's own email is in quote-notify.mjs. Off
 * until RESEND_API_KEY and EMAIL_FROM are set. Logs carry no personal data.
 */
import { DateTime } from "luxon";

const read = (env, name) => (typeof env[name] === "string" ? env[name].trim() : "");
const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function localStart(meeting) {
  const start = DateTime.fromISO(meeting.startsAt, { zone: "utc" }).setZone(meeting.timeZone || "America/Chicago").setLocale("en-US");
  return start.isValid ? start : DateTime.fromISO(meeting.startsAt, { zone: "America/Chicago" }).setLocale("en-US");
}

/** The confirmation email, with the time in the visitor's own zone: { subject, html, text }. */
export function renderConfirmationEmail(meeting) {
  const start = localStart(meeting);
  const when = `${start.toFormat("cccc, LLLL d, yyyy 'at' h:mm a")} ${start.toFormat("ZZZZ")}`;
  const minutes = Math.round((Date.parse(meeting.endsAt) - Date.parse(meeting.startsAt)) / 60_000);
  const facts = [
    ["When", when],
    ["Length", `${minutes} minutes`],
    ...(meeting.hostName ? [["With", meeting.hostName]] : []),
  ];
  const cell = "padding:10px 0;border-top:1px solid #dfe4ec;font-size:16px;line-height:1.45;vertical-align:top;";
  const rows = [
    ...facts.map(([label, value]) => [label, escapeHtml(value)]),
    ...(meeting.meetUrl
      ? [["Join", `<a href="${escapeHtml(meeting.meetUrl)}" style="color:#0a2d5b;">${escapeHtml(meeting.meetUrl)}</a>`]]
      : []),
  ].map(([label, value]) => `<tr><td style="${cell}width:90px;color:#586274;">${label}</td><td style="${cell}color:#0b1222;">${value}</td></tr>`).join("");
  const manage = meeting.manageUrl
    ? `<p style="margin:24px 0 0;font-size:15px;line-height:1.5;">Need a different time? <a href="${escapeHtml(meeting.manageUrl)}" style="color:#0a2d5b;">Reschedule or cancel</a>.</p>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Your Tymo demo is booked</title></head>
<body style="margin:0;padding:24px 12px;background:#f3f5f9;font-family:Arial,Helvetica,sans-serif;color:#0b1222;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #dfe4ec;">
<tr><td style="background:#000924;padding:16px 24px;color:#ffffff;font-size:15px;font-weight:700;letter-spacing:.18em;">TYMO</td></tr>
<tr><td style="padding:28px 24px 32px;">
<h1 style="margin:0 0 10px;font-size:24px;line-height:1.25;">Your demo is booked</h1>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5;">Hi ${escapeHtml(meeting.name)}, thanks for booking a Tymo demo for ${escapeHtml(meeting.business)}. We’ll talk on Google Meet.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${rows}</table>
${manage}
<p style="margin:16px 0 0;font-size:15px;line-height:1.5;">Questions before then? Reply to this email.</p>
</td></tr></table>
</td></tr></table>
</body>
</html>`;
  const text = [
    `Hi ${meeting.name},`,
    "",
    `Thanks for booking a Tymo demo for ${meeting.business}. We'll talk on Google Meet.`,
    "",
    ...facts.map(([label, value]) => `${label}: ${value}`),
    ...(meeting.meetUrl ? [`Join: ${meeting.meetUrl}`] : []),
    ...(meeting.manageUrl ? ["", `Reschedule or cancel: ${meeting.manageUrl}`] : []),
    "",
    "Questions before then? Reply to this email.",
  ].join("\n");
  return { subject: `Your Tymo demo is booked: ${start.toFormat("ccc, LLL d 'at' h:mm a")} ${start.toFormat("ZZZZ")}`, html, text };
}

/**
 * Returns `confirm(meeting)`, or null until RESEND_API_KEY and EMAIL_FROM are
 * set. Never throws: the demo is already booked, and Google sends its invite.
 */
export function createVisitorConfirmation(env = process.env, fetchImpl = fetch) {
  const key = read(env, "RESEND_API_KEY");
  const from = read(env, "EMAIL_FROM").replace(/[\r\n]/g, "");
  if (!key || !from) return null;
  const replyTo = read(env, "TYMO_MEETING_HOST_EMAIL");

  return async function confirm(meeting) {
    try {
      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `tymo-meeting-confirmation-${meeting.id}`,
        },
        body: JSON.stringify({
          from: from.includes("<") ? from : `"Tymo" <${from}>`,
          to: [meeting.email],
          ...(replyTo ? { reply_to: replyTo } : {}),
          ...renderConfirmationEmail(meeting),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return true;
      console.warn(`[meetings] Confirmation email failed: Resend answered ${response.status}.`);
    } catch {
      console.warn("[meetings] Confirmation email failed: could not reach Resend.");
    }
    return false;
  };
}
