import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdminHandler } from "./admin-http.mjs";
import { createIntakeHandler } from "./intake-http.mjs";
import { MeetingConfigError, meetingConfigFromEnv } from "./meeting-config.mjs";
import { createMeetingProvider } from "./meeting-google.mjs";
import { createMeetingHandler, renderSchedulePage } from "./meeting-http.mjs";
import { createQuoteHandler, renderQuotePage } from "./quote-http.mjs";
import { createMemoryMeetingStore, openQuoteStore } from "./quote-store.mjs";

const root = await realpath(fileURLToPath(new URL("..", import.meta.url)));
const port = Number(process.argv[2] ?? process.env.PORT ?? 3003);
const host = process.argv[3] ?? "0.0.0.0";
const databaseUrl = process.env.TYMO_LEADS_DATABASE_URL;
const quoteStore = databaseUrl ? openQuoteStore(databaseUrl) : null;
const behindRailway = Boolean(process.env.RAILWAY_ENVIRONMENT_ID);
const handleQuote = createQuoteHandler(quoteStore, behindRailway);
// Legacy: nothing links to /api/intake now, but posts from pages loaded before the scheduler still land.
const handleIntake = createIntakeHandler(quoteStore, behindRailway);
const handleAdmin = createAdminHandler(quoteStore, { behindRailway });

/** The demo scheduler's settings, or null (scheduling answers 503) when unset in production or invalid. */
function readMeetingConfig() {
  try {
    return meetingConfigFromEnv();
  } catch (error) {
    if (!(error instanceof MeetingConfigError)) throw error;
    console.warn(`[meetings] Demo scheduling is off: ${error.message}`);
    return null;
  }
}
const meetingConfig = readMeetingConfig();
const meetingProvider = meetingConfig ? createMeetingProvider(meetingConfig) : null;
// The fake calendar without a database books into memory, so local dev can be clicked through.
const meetingStore = quoteStore ?? (meetingConfig?.provider === "fake" ? createMemoryMeetingStore() : null);
const meetings = createMeetingHandler({ store: meetingStore, provider: meetingProvider, config: meetingConfig, behindRailway });

const publicPages = new Set([
  "/index.html", "/company-intake.html", "/faq.html", "/pricing.html",
  "/fonts.css", "/style.css", "/hero.css", "/product.css", "/lower.css", "/pages.css", "/schedule.css", "/pricing.css",
  "/hero.js", "/product.js", "/strip.js", "/schedule.js",
  "/assets/barlowcondensed-LICENSE.txt", "/assets/dmsans-LICENSE.txt", "/assets/chivo-LICENSE.txt",
]);
const redirects = new Map([
  ["/faq", "/faq.html"],
  ["/pricing", "/pricing.html"],
  ["/company-intake", "/company-intake.html"],
  ["/demo", "/company-intake.html"],
]);
// Every public page is first-party only: no inline scripts or styles, nothing third-party.
const pageSecurityPolicy = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; "
  + "font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";
const meetingPagePath = /^\/meeting\/[A-Za-z0-9_-]{43}$/;
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".jpg": "image/jpeg",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
};

const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000, connectionsCheckingInterval: 5_000 }, async (req, res) => {
  const target = req.url ?? "/";
  const queryStart = target.indexOf("?");
  let pathname;
  try {
    pathname = decodeURIComponent(queryStart === -1 ? target : target.slice(0, queryStart));
  } catch {
    res.writeHead(400).end("Invalid path");
    return;
  }
  if (pathname === "/api/quote" || pathname === "/api/health") {
    await handleQuote(req, res, pathname);
    return;
  }
  if (pathname === "/api/intake") {
    await handleIntake(req, res);
    return;
  }
  if (pathname === "/api/meetings" || pathname.startsWith("/api/meetings/")) {
    await meetings.handle(req, res, pathname);
    return;
  }
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    await handleAdmin(req, res, pathname);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" }).end("Method not allowed");
    return;
  }
  if (redirects.has(pathname)) {
    res.writeHead(301, { location: redirects.get(pathname) + (queryStart === -1 ? "" : target.slice(queryStart)) }).end();
    return;
  }
  if (pathname === "/") pathname = "/index.html";

  // A booking's manage page: meeting.html, which reads the token from the address.
  const isMeetingPage = meetingPagePath.test(pathname);
  if (isMeetingPage) pathname = "/meeting.html";
  else if (pathname === "/meeting.html" || pathname.startsWith("/meeting/")) {
    res.writeHead(404).end("Not found");
    return;
  }

  const isPublicAsset = /^\/assets\/[a-zA-Z0-9][a-zA-Z0-9_-]*\.(jpg|ttf|webp)$/.test(pathname);
  if (!publicPages.has(pathname) && !isPublicAsset && !isMeetingPage) {
    res.writeHead(404).end("Not found");
    return;
  }

  const file = join(root, pathname);
  try {
    if (await realpath(file) !== file) {
      res.writeHead(404).end("Not found");
      return;
    }
    const source = await readFile(file);
    const query = new URLSearchParams(queryStart === -1 ? "" : target.slice(queryStart + 1));
    const isQuotePage = pathname === "/index.html";
    const isIntakePage = pathname === "/company-intake.html";
    let body = source;
    if (isQuotePage) body = renderQuotePage(source, query.get("quote"));
    if (isIntakePage) {
      // Never fails: without open times the no-script list says so in words.
      const fallbackSlots = await meetings.fallbackSlots();
      body = renderSchedulePage(source, { state: query.get("meeting"), fallbackSlots, timeZone: meetingConfig?.timeZone });
    }
    const type = contentTypes[extname(file)];
    res.writeHead(200, {
      "content-type": type,
      "content-length": body.length,
      "x-content-type-options": "nosniff",
      ...(type.startsWith("text/html") ? { "content-security-policy": pageSecurityPolicy } : {}),
      // These pages carry a fresh retry id (or open times) on every load; the manage page's address is a secret.
      ...(isQuotePage || isIntakePage || isMeetingPage ? { "cache-control": "no-store" } : {}),
      ...(isMeetingPage ? { "referrer-policy": "no-referrer", "x-robots-tag": "noindex" } : {}),
    }).end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(404).end("Not found");
  }
});

quoteStore?.initialize().catch(() => console.warn("[quotes] Quote database initialization will be retried."));
server.listen(port, host, () => console.log(`Tymo website listening on ${host}:${server.address().port}`));
