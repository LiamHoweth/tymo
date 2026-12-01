#!/usr/bin/env node
/**
 * Issue (or rotate) one company app's Tymo API credential.
 *
 *   node packages/platform/scripts/issue-company-key.mjs \
 *     --company-project <Railway project id> --service advance-web --environment staging \
 *     --tymo-project <Tymo project id> --tymo-service tymo-services \
 *     --id advance-web-staging --app web --tenants redbud \
 *     --url https://advance-web-staging.up.railway.app [--demo] [--dry-run]
 *
 * 1. Generates a random key "tymo_<id>_<secret>".
 * 2. Pipes it into the company service's TYMO_API_KEY over stdin (never on a
 *    command line, never printed).
 * 3. Upserts the client entry (sha256 of the key only) into
 *    TYMO_API_CLIENTS on Tymo services in the same environment name.
 *
 * Both variable changes are staged with --skip-deploys; redeploy Tymo
 * services first, then the company app. Revoke a credential by deleting
 * its entry from TYMO_API_CLIENTS. Requires the Railway CLI, logged in.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const cfg = {
  companyProject: opt("company-project"),
  service: opt("service"),
  environment: opt("environment"),
  tymoProject: opt("tymo-project"),
  tymoService: opt("tymo-service") ?? "tymo-services",
  tymoEnvironment: opt("tymo-environment") ?? opt("environment"),
  id: opt("id"),
  app: opt("app"),
  tenants: (opt("tenants") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  url: (opt("url") ?? "").replace(/\/+$/, ""),
  demo: flag("demo"),
  dryRun: flag("dry-run"),
};

function fail(msg) {
  console.error(`issue-company-key: ${msg}`);
  process.exit(1);
}
for (const k of ["companyProject", "service", "environment", "tymoProject", "id", "app", "url"]) {
  if (!cfg[k]) fail(`missing --${k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())}`);
}
if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(cfg.id)) fail("--id must be lowercase letters, digits and dashes");
if (cfg.app !== "web" && cfg.app !== "staff") fail("--app must be web or staff");
if (cfg.tenants.length === 0 || cfg.tenants.some((t) => !/^[a-z0-9-]{1,64}$/.test(t))) fail("--tenants: comma-separated slugs");
if (!/^https?:\/\/\S+$/.test(cfg.url)) fail("--url must be the app's public https URL");

function railway(args, input) {
  const res = spawnSync("railway", args, { input, encoding: "utf8", shell: process.platform === "win32" });
  if (res.status !== 0) fail(`railway ${args.slice(0, 2).join(" ")} failed: ${(res.stderr || res.stdout || "").trim().split("\n").pop()}`);
  return res.stdout;
}

const key = `tymo_${cfg.id}_${randomBytes(32).toString("base64url")}`;
const entry = {
  id: cfg.id,
  app: cfg.app,
  tenants: cfg.tenants,
  url: cfg.url,
  keySha256: createHash("sha256").update(key, "utf8").digest("hex"),
  demo: cfg.demo,
};

// Current client list on Tymo services (hashes and URLs only; no secrets).
const vars = JSON.parse(
  railway(["variables", "--json", "-p", cfg.tymoProject, "-s", cfg.tymoService, "-e", cfg.tymoEnvironment]) || "{}",
);
let clients = [];
try {
  clients = vars.TYMO_API_CLIENTS ? JSON.parse(vars.TYMO_API_CLIENTS) : [];
} catch {
  fail("TYMO_API_CLIENTS on Tymo services is not valid JSON; fix it first");
}
const next = [...clients.filter((c) => c.id !== entry.id), entry];

if (cfg.dryRun) {
  console.log(JSON.stringify({ wouldSet: { [`${cfg.service}.TYMO_API_KEY`]: "<generated>", TYMO_API_CLIENTS: next } }, null, 2));
  process.exit(0);
}

railway(
  ["variable", "set", "TYMO_API_KEY", "--stdin", "--skip-deploys", "-p", cfg.companyProject, "-s", cfg.service, "-e", cfg.environment],
  key,
);
railway(
  ["variable", "set", "TYMO_API_CLIENTS", "--stdin", "--skip-deploys", "-p", cfg.tymoProject, "-s", cfg.tymoService, "-e", cfg.tymoEnvironment],
  JSON.stringify(next),
);
console.log(
  `Issued ${entry.id} (${entry.app}, tenants ${entry.tenants.join(",")}${entry.demo ? ", demo" : ""}). ` +
    `${clients.some((c) => c.id === entry.id) ? "Rotated the previous key. " : ""}` +
    `Staged TYMO_API_KEY on ${cfg.service} and TYMO_API_CLIENTS on ${cfg.tymoService} (${cfg.tymoEnvironment}). Redeploy ${cfg.tymoService} first.`,
);
