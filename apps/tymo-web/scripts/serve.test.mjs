import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pagePolicy = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; "
  + "font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

/**
 * Starts serve.mjs on a free port without a database, email or meeting
 * settings: the scheduler runs on the fake calendar with bookings in memory.
 * `extraEnv` adds settings on top.
 */
async function startSite(t, extraEnv = {}) {
  const env = { ...process.env, NODE_ENV: "development" };
  for (const name of Object.keys(env)) {
    if (name.startsWith("TYMO_MEETING_") || name.startsWith("GOOGLE_SA_")) delete env[name];
  }
  for (const name of [
    "TYMO_LEADS_DATABASE_URL", "RAILWAY_ENVIRONMENT_ID", "TYMO_ADMIN_USER", "TYMO_ADMIN_PASSWORD", "SESSION_SECRET",
    "TYMO_QUOTE_NOTIFY_TO", "RESEND_API_KEY", "TYMO_WEB_URL", "RAILWAY_PUBLIC_DOMAIN",
  ]) {
    delete env[name];
  }
  Object.assign(env, extraEnv);
  const server = spawn(process.execPath, [fileURLToPath(new URL("./serve.mjs", import.meta.url)), "0", "127.0.0.1"], {
    env, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill();
      await once(server, "exit");
    }
  });
  let output = "";
  server.stdout.setEncoding("utf8");
  const port = await new Promise((resolve, reject) => {
    server.once("exit", () => reject(new Error(`serve.mjs exited: ${output}`)));
    server.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /listening on 127\.0\.0\.1:(\d+)/.exec(output);
      if (match) resolve(Number(match[1]));
    });
  });
  return `http://127.0.0.1:${port}`;
}

const get = (base, path, init = {}) => fetch(`${base}${path}`, { redirect: "manual", ...init });

test("serves the redesigned pages, styles, photos and font license", async (t) => {
  const base = await startSite(t);
  for (const [path, type] of [
    ["/", "text/html; charset=utf-8"],
    ["/company-intake.html", "text/html; charset=utf-8"],
    ["/faq.html", "text/html; charset=utf-8"],
    ["/pricing.html", "text/html; charset=utf-8"],
    ["/pricing.css", "text/css; charset=utf-8"],
    ["/pages.css", "text/css; charset=utf-8"],
    ["/schedule.css", "text/css; charset=utf-8"],
    ["/schedule.js", "text/javascript; charset=utf-8"],
    ["/assets/desk-sport.webp", "image/webp"],
    ["/assets/desk-venue.webp", "image/webp"],
    ["/assets/chivo-bold-italic.ttf", "font/ttf"],
    ["/assets/chivo-LICENSE.txt", "text/plain; charset=utf-8"],
  ]) {
    const response = await get(base, path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-type"), type, path);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
    assert.ok((await response.arrayBuffer()).byteLength > 0, path);
  }
  assert.equal((await get(base, "/faq.html")).headers.get("cache-control"), null, "static pages stay cacheable");
  for (const path of ["/", "/company-intake.html", "/faq.html"]) {
    assert.equal((await get(base, path)).headers.get("content-security-policy"), pagePolicy, path);
  }
  assert.equal((await get(base, "/style.css")).headers.get("content-security-policy"), null, "only pages carry the policy");
  assert.equal((await get(base, "/demo.js")).status, 404, "demo.js is gone");
  assert.equal((await get(base, "/meeting.html")).status, 404, "the manage page is served only under /meeting/<token>");
  assert.equal((await get(base, "/assets/missing.webp")).status, 404);
  assert.equal((await get(base, "/assets/desk-sport.WEBP")).status, 404);
  assert.equal((await get(base, "/package.json")).status, 404);
  assert.equal((await get(base, "/scripts/serve.mjs")).status, 404);
});

test("the demo page names the host only after booking", async () => {
  const site = new URL("../", import.meta.url);
  const intake = await readFile(new URL("company-intake.html", site), "utf8");
  const [brief, confirmed] = intake.split('data-pane="done"');
  assert.doesNotMatch(brief, /<span>With<\/span>|data-host/, "nothing before the confirmation says who the call is with");
  for (const field of ["data-done-host", "data-done-when", "data-done-length"]) assert.match(confirmed, new RegExp(field), field);
  const manage = await readFile(new URL("meeting.html", site), "utf8");
  for (const field of ["data-view-host", "data-view-when", "data-view-length"]) assert.match(manage, new RegExp(field), field);
});

test("every file the site pages and styles reference is served", async (t) => {
  const base = await startSite(t);
  const site = new URL("../", import.meta.url);
  const references = new Set();
  for (const page of ["index.html", "company-intake.html", "faq.html", "meeting.html"]) {
    const html = await readFile(new URL(page, site), "utf8");
    for (const [, ref] of html.matchAll(/(?:href|src)="([^"#?]+)/g)) {
      if (!/^(?:https?:|mailto:|tel:)/.test(ref)) references.add(new URL(ref, `http://site.test/${page}`).pathname);
    }
  }
  for (const sheet of ["fonts.css", "style.css", "hero.css", "product.css", "lower.css", "pages.css", "schedule.css"]) {
    const css = await readFile(new URL(sheet, site), "utf8");
    for (const [, ref] of css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
      if (!ref.startsWith("data:")) references.add(new URL(ref, `http://site.test/${sheet}`).pathname);
    }
  }
  assert.ok(references.size > 20, "found the site's references");
  for (const path of references) {
    assert.equal((await get(base, path)).status, 200, path);
  }
});

test("redirects the short paths", async (t) => {
  const base = await startSite(t);
  for (const [path, location] of [
    ["/faq", "/faq.html"],
    ["/pricing", "/pricing.html"],
    ["/company-intake", "/company-intake.html"],
    ["/demo", "/company-intake.html"],
    ["/demo?ref=card", "/company-intake.html?ref=card"],
  ]) {
    const response = await get(base, path);
    assert.equal(response.status, 301, path);
    assert.equal(response.headers.get("location"), location, path);
  }
  assert.equal((await get(base, "/faq", { method: "HEAD" })).status, 301);
  assert.equal((await get(base, "/faq", { method: "POST" })).status, 405);
  assert.equal((await get(base, "/faq/")).status, 404);
});

test("public pages have no inline scripts, styles or event handlers, so the policy holds", async () => {
  const site = new URL("../", import.meta.url);
  for (const page of ["index.html", "company-intake.html", "faq.html", "meeting.html"]) {
    const html = await readFile(new URL(page, site), "utf8");
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${page}: inline script`);
    assert.doesNotMatch(html, /<style[\s>]/i, `${page}: inline style element`);
    assert.doesNotMatch(html, /\sstyle="/i, `${page}: style attribute`);
    assert.doesNotMatch(html, /\son[a-z]+="/i, `${page}: event handler attribute`);
    assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\/(?!www\.w3\.org)/i, `${page}: third-party resource`);
  }
});

test("serves the scheduler page with a retry id, the no-script slot list and native post states", async (t) => {
  const base = await startSite(t);
  const page = await get(base, "/company-intake.html");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("content-security-policy"), pagePolicy);
  const html = await page.text();
  assert.match(html, /<form id="meeting-form" class="meeting-form" action="\/api\/meetings" method="post"><input type="hidden" name="_request_id" value="[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}">/);
  assert.equal(html.match(/name="_request_id"/g).length, 1);
  assert.ok(!html.includes("<!-- slot-fallback -->"));
  assert.match(html, /<noscript><fieldset class="slot-fallback"><legend>Pick a time <span>\(times in Central Time\)<\/span><\/legend><input type="hidden" name="time_zone" value="America\/Chicago">/);
  const days = html.match(/<div class="slot-fallback-day"/g) ?? [];
  assert.equal(days.length, 5, "the next five open days");
  assert.match(html, /<input type="radio" name="slot_start" value="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z" required> \d{1,2}:\d{2} [AP]M<\/label>/);
  assert.ok(html.includes('<p class="meeting-status" role="status" data-meeting-status hidden></p>'));
  assert.ok(!html.includes("/api/intake"), "nothing posts to the legacy intake");
  const again = await (await get(base, "/company-intake.html")).text();
  assert.notEqual(again, html, "each load gets its own retry id");

  const taken = await (await get(base, "/company-intake.html?meeting=taken")).text();
  assert.ok(taken.includes('<p class="meeting-status" role="status" data-meeting-status tabindex="-1" autofocus>That time was just booked. Pick another.</p>'));
  const error = await (await get(base, "/company-intake.html?meeting=error")).text();
  assert.match(error, /data-meeting-status tabindex="-1" autofocus>We couldn’t book that time\./);

  const head = await get(base, "/company-intake.html", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("books, reads, moves and cancels a demo end to end on the fake calendar", async (t) => {
  const base = await startSite(t);
  const slots = await get(base, "/api/meetings/slots");
  assert.equal(slots.status, 200);
  const list = await slots.json();
  assert.equal(list.ok, true);
  assert.equal(list.timeZone, "America/Chicago");
  const open = list.days.flatMap((day) => day.slots);
  assert.ok(open.length >= 2, "the fake calendar leaves times open");

  const body = new FormData();
  for (const [key, value] of Object.entries({
    business: "Example Fieldhouse", name: "Avery Tester", email: "avery@example.test", offerings: "Two fields",
    slot_start: open[0], time_zone: "America/New_York",
  })) {
    body.append(key, value);
  }
  const booked = await get(base, "/api/meetings", { method: "POST", body, headers: { Accept: "application/json" } });
  assert.equal(booked.status, 201);
  const { meeting } = await booked.json();
  assert.equal(meeting.startsAt, open[0]);
  assert.equal(meeting.meetUrl, "https://meet.google.com/fak-emee-tng");
  assert.match(meeting.manageUrl, /^\/meeting\/[A-Za-z0-9_-]{43}$/);
  const token = meeting.manageUrl.slice("/meeting/".length);

  const managePage = await get(base, meeting.manageUrl);
  assert.equal(managePage.status, 200);
  assert.equal(managePage.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(managePage.headers.get("cache-control"), "no-store");
  assert.equal(managePage.headers.get("referrer-policy"), "no-referrer");
  assert.equal(managePage.headers.get("content-security-policy"), pagePolicy);
  assert.equal((await get(base, `${meeting.manageUrl}?booked=1`)).status, 200);
  assert.equal((await get(base, "/meeting/short")).status, 404);
  assert.equal((await get(base, `/meeting/${token}/x`)).status, 404);

  const read = await (await get(base, `/api/meetings/${token}`)).json();
  assert.deepEqual(read.meeting, {
    startsAt: open[0], endsAt: meeting.endsAt, timeZone: "America/New_York", status: "booked",
    meetUrl: "https://meet.google.com/fak-emee-tng", business: "Example Fieldhouse", name: "Avery Tester", hostName: null,
  });
  const after = (await (await get(base, "/api/meetings/slots")).json()).days.flatMap((day) => day.slots);
  assert.ok(!after.includes(open[0]), "the booked time leaves the list");

  const target = after.find((slot) => Date.parse(slot) - Date.parse(open[0]) >= 24 * 3_600_000) ?? after.at(-1);
  const moved = await get(base, `/api/meetings/${token}`, {
    method: "POST", body: new URLSearchParams({ action: "move", slot_start: target }), headers: { Accept: "application/json" },
  });
  assert.equal(moved.status, 200);
  assert.equal((await moved.json()).meeting.startsAt, target);
  const cancelled = await get(base, `/api/meetings/${token}`, {
    method: "POST", body: new URLSearchParams({ action: "cancel" }), headers: { Accept: "text/html" },
  });
  assert.equal(cancelled.status, 303);
  assert.equal(cancelled.headers.get("location"), `/meeting/${token}`);
  assert.equal((await (await get(base, `/api/meetings/${token}`)).json()).meeting.status, "cancelled");
});

test("without meeting settings in production, scheduling answers 503 and the page says times can't be shown", async (t) => {
  const base = await startSite(t, { NODE_ENV: "production" });
  const slots = await get(base, "/api/meetings/slots");
  assert.equal(slots.status, 503);
  assert.equal((await slots.json()).code, "unavailable");
  const html = await (await get(base, "/company-intake.html")).text();
  assert.ok(html.includes('<fieldset class="slot-fallback"><legend>Pick a time</legend><p>Open times can’t be shown right now.'));
  assert.equal((await get(base, `/api/meetings/${"A".repeat(43)}`)).status, 503);
});

test("invalid meeting settings turn scheduling off without stopping the site", async (t) => {
  const base = await startSite(t, { TYMO_MEETING_PROVIDER: "carrier-pigeon" });
  assert.equal((await get(base, "/")).status, 200);
  assert.equal((await get(base, "/api/meetings/slots")).status, 503);
});

test("routes /api/intake and keeps /api/quote and /api/health", async (t) => {
  const base = await startSite(t);
  const body = new FormData();
  for (const [key, value] of Object.entries({
    business: "Example Fieldhouse", name: "Avery Tester", email: "avery@example.test",
    offerings: "Two fields", booking_workflow: "Email",
  })) {
    body.append(key, value);
  }
  const intake = await get(base, "/api/intake", { method: "POST", body, headers: { Accept: "application/json" } });
  assert.equal(intake.status, 503, "no database configured");
  assert.deepEqual(await intake.json(), { ok: false, message: "Demo requests are temporarily unavailable. Please try again soon." });
  assert.equal((await get(base, "/api/intake")).status, 405);

  const quote = await get(base, "/api/quote", {
    method: "POST",
    body: new URLSearchParams({ name: "Avery Tester", business: "Example Rink", business_type: "Sports facility", email: "avery@example.test" }),
    headers: { Accept: "application/json" },
  });
  assert.equal(quote.status, 503);
  assert.equal((await get(base, "/api/health")).status, 503);
});
