import assert from "node:assert/strict";
import { test } from "node:test";
import { createVisitorConfirmation, renderConfirmationEmail } from "./meeting-messages.mjs";

const meeting = {
  id: "3f9c1a2b-7d4e-4c8f-a1b2-c3d4e5f60718", name: "Avery <Tester>", business: "Example Fieldhouse", email: "avery@example.test",
  offerings: "Fields", startsAt: "2026-12-07T15:00:00.000Z", endsAt: "2026-12-07T15:15:00.000Z",
  timeZone: "America/New_York", tokenHash: "a".repeat(64), meetUrl: "https://meet.google.com/abc-defg-hij",
  manageUrl: "https://example.test/meeting/token", hostName: "Example Host",
};
const mail = { RESEND_API_KEY: "key", EMAIL_FROM: "bookings@example.test", TYMO_MEETING_HOST_EMAIL: "host@example.test" };

test("confirms the date in the visitor's zone, escaped, with the Meet and manage links", () => {
  const email = renderConfirmationEmail(meeting);
  assert.equal(email.subject, "Your Tymo demo is booked: Mon, Dec 7 at 10:00 AM EST");
  assert.match(email.text, /When: Monday, December 7, 2026 at 10:00 AM EST\nLength: 15 minutes\nWith: Example Host/);
  for (const part of [meeting.meetUrl, meeting.manageUrl]) assert.ok(email.text.includes(part) && email.html.includes(part));
  assert.ok(email.html.includes("Avery &lt;Tester&gt;") && !email.html.includes("<Tester>"));
});

test("emails the visitor once per booking and never throws", async () => {
  assert.equal(createVisitorConfirmation({}), null);
  let sent;
  assert.equal(await createVisitorConfirmation(mail, async (url, init) => { sent = init; return { ok: true }; })(meeting), true);
  const body = JSON.parse(sent.body);
  assert.deepEqual([body.to, body.reply_to, body.from], [["avery@example.test"], "host@example.test", '"Tymo" <bookings@example.test>']);
  assert.equal(sent.headers["Idempotency-Key"], `tymo-meeting-confirmation-${meeting.id}`);
  assert.equal(await createVisitorConfirmation(mail, async () => { throw new Error("down"); })(meeting), false);
});
