#!/usr/bin/env node
/**
 * Copy booking data between two Postgres databases that can't reach each
 * other (e.g. separate Railway projects), preserving ids and links.
 * Runs inside a service that has DATABASE_URL; data moves as a gzip+base64
 * file you carry between the two (`railway ssh` both ways).
 *
 *   node copy-tables.cjs export > dump.b64      # source database
 *   node copy-tables.cjs import < dump.b64      # target, already migrated, no seed
 *   node copy-tables.cjs counts                 # per-table row counts (JSON)
 *
 * import refuses a target that already has tenants unless --replace is given,
 * and runs in one transaction with FK/trigger checks deferred
 * (session_replication_role = replica), so check foreign keys afterwards
 * (no orphan rows) along with row counts, RLS and the tymo_app role.
 */
// CommonJS on purpose: injected into running containers and run with NODE_PATH, outside any build.
/* eslint-disable @typescript-eslint/no-require-imports */
const pg = require("pg");
const zlib = require("node:zlib");

const SKIP = new Set([]);

async function tables(c) {
  const r = await c.query(
    "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1",
  );
  return r.rows.map((x) => x.table_name).filter((t) => !SKIP.has(t));
}

async function counts(c) {
  const out = {};
  for (const t of await tables(c)) out[t] = (await c.query(`select count(*)::int n from "${t}"`)).rows[0].n;
  return out;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  const mode = process.argv[2];
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    if (mode === "counts") {
      console.log(JSON.stringify(await counts(c)));
    } else if (mode === "export") {
      const data = {};
      await c.query("begin isolation level repeatable read read only");
      for (const t of await tables(c)) data[t] = (await c.query(`select coalesce(json_agg(x), '[]'::json) rows from "${t}" x`)).rows[0].rows;
      await c.query("commit");
      const payload = { exportedAt: new Date().toISOString(), counts: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])), data };
      process.stdout.write(zlib.gzipSync(JSON.stringify(payload)).toString("base64"));
    } else if (mode === "import") {
      const raw = await readStdin();
      const payload = JSON.parse(zlib.gunzipSync(Buffer.from(raw, "base64")).toString("utf8"));
      const target = await tables(c);
      const existing = (await c.query("select count(*)::int n from tenants")).rows[0].n;
      if (existing > 0 && !process.argv.includes("--replace")) throw new Error(`target already has ${existing} tenants; pass --replace to overwrite`);
      await c.query("begin");
      await c.query("set local session_replication_role = replica");
      if (process.argv.includes("--replace")) await c.query(`truncate ${target.map((t) => `"${t}"`).join(", ")} cascade`);
      for (const [t, rows] of Object.entries(payload.data)) {
        if (!target.includes(t)) throw new Error(`target has no table ${t} (migrations differ?)`);
        if (rows.length === 0) continue;
        await c.query(`insert into "${t}" select * from json_populate_recordset(null::"${t}", $1::json)`, [JSON.stringify(rows)]);
      }
      // Sequences behind serial/identity columns follow the copied ids.
      const seqs = await c.query(`
        select s.relname seq, t.relname tbl, a.attname col
        from pg_class s join pg_depend d on d.objid = s.oid
        join pg_class t on d.refobjid = t.oid join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
        join pg_namespace n on n.oid = t.relnamespace
        where s.relkind = 'S' and n.nspname = 'public'`);
      for (const s of seqs.rows) {
        await c.query(`select setval('"${s.seq}"', greatest(coalesce((select max("${s.col}") from "${s.tbl}"), 0), 1))`);
      }
      await c.query("set local session_replication_role = origin");
      await c.query("commit");
      const after = await counts(c);
      const mismatched = Object.entries(payload.counts).filter(([t, n]) => after[t] !== n);
      console.log(JSON.stringify({ imported: payload.counts, exportedAt: payload.exportedAt, mismatched }));
      if (mismatched.length) process.exitCode = 2;
    } else {
      throw new Error("usage: copy-tables.cjs export|import [--replace]|counts");
    }
  } catch (err) {
    try {
      await c.query("rollback");
    } catch {}
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    await c.end();
  }
}
main();
