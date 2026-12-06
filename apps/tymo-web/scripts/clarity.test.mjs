import assert from "node:assert/strict";
import { test } from "node:test";
import { addClarity, clarityProjectId, clarityTag } from "./clarity.mjs";

test("reads only a well-formed project id", (t) => {
  t.mock.method(console, "warn", () => {});
  assert.equal(clarityProjectId({}), null);
  assert.equal(clarityProjectId({ CLARITY_PROJECT_ID: "  " }), null);
  assert.equal(clarityProjectId({ CLARITY_PROJECT_ID: " abc123xyz9 " }), "abc123xyz9");
  assert.equal(clarityProjectId({ CLARITY_PROJECT_ID: 'abc"</script><script>alert(1)' }), null);
  assert.equal(console.warn.mock.callCount(), 1);
});

test("puts the tag just before </head> and leaves other pages alone", () => {
  const page = Buffer.from("<html><head><title>Tymo — Booking</title></head><body></body></html>");
  const tagged = addClarity(page, "abc123xyz9").toString("utf8");
  assert.equal(tagged, `<html><head><title>Tymo — Booking</title>${clarityTag("abc123xyz9")}</head><body></body></html>`);
  assert.ok(tagged.includes('t.src="https://www.clarity.ms/tag/"+i'));
  assert.equal(addClarity(page, null), page);
  const noHead = Buffer.from("plain text");
  assert.equal(addClarity(noHead, "abc123xyz9"), noHead);
});
