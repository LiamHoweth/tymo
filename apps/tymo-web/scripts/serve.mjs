import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdminHandler } from "./admin-http.mjs";
import { addClarity, clarityProjectId } from "./clarity.mjs";
import { createIntakeHandler, renderIntakePage } from "./intake-http.mjs";
import { createQuoteHandler, renderQuotePage } from "./quote-http.mjs";
import { openQuoteStore } from "./quote-store.mjs";

const root = await realpath(fileURLToPath(new URL("..", import.meta.url)));
const port = Number(process.argv[2] ?? process.env.PORT ?? 3003);
const host = process.argv[3] ?? "0.0.0.0";
const databaseUrl = process.env.TYMO_LEADS_DATABASE_URL;
const quoteStore = databaseUrl ? openQuoteStore(databaseUrl) : null;
const handleQuote = createQuoteHandler(quoteStore, Boolean(process.env.RAILWAY_ENVIRONMENT_ID));
const handleIntake = createIntakeHandler(quoteStore, Boolean(process.env.RAILWAY_ENVIRONMENT_ID));
const handleAdmin = createAdminHandler(quoteStore, { behindRailway: Boolean(process.env.RAILWAY_ENVIRONMENT_ID) });
const clarityId = clarityProjectId();
const publicPages = new Set([
  "/index.html", "/company-intake.html", "/faq.html", "/pricing.html",
  "/fonts.css", "/style.css", "/hero.css", "/product.css", "/lower.css", "/pages.css", "/pricing.css",
  "/hero.js", "/product.js", "/demo.js", "/strip.js",
  "/assets/barlowcondensed-LICENSE.txt", "/assets/dmsans-LICENSE.txt", "/assets/chivo-LICENSE.txt",
]);
const redirects = new Map([
  ["/faq", "/faq.html"],
  ["/pricing", "/pricing.html"],
  ["/company-intake", "/company-intake.html"],
  ["/demo", "/company-intake.html"],
]);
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

  const isPublicAsset = /^\/assets\/[a-zA-Z0-9][a-zA-Z0-9_-]*\.(jpg|ttf|webp)$/.test(pathname);
  if (!publicPages.has(pathname) && !isPublicAsset) {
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
    if (isIntakePage) body = renderIntakePage(source, query.get("intake"));
    if (extname(file) === ".html") body = addClarity(body, clarityId);
    res.writeHead(200, {
      "content-type": contentTypes[extname(file)],
      "content-length": body.length,
      "x-content-type-options": "nosniff",
      // These pages carry a fresh retry id on every load.
      ...(isQuotePage || isIntakePage ? { "cache-control": "no-store" } : {}),
    }).end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(404).end("Not found");
  }
});

quoteStore?.initialize().catch(() => console.warn("[quotes] Quote database initialization will be retried."));
server.listen(port, host, () => console.log(`Tymo website listening on ${host}:${server.address().port}`));
