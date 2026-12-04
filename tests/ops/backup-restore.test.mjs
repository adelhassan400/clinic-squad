/**
 * Backup and restore drill, on throwaway data only.
 *
 * Takes a dump the way .github/workflows/db-backup.yml does
 * (pg_dump | gzip | openssl enc), restores it into a brand-new empty database
 * with scripts/db-restore-verify.sh and checks the result. Also checks that the
 * script fails loudly on a wrong passphrase, a damaged file, a non-empty target
 * and a restored copy that differs from the source.
 *
 * Prerequisites: pg_dump and psql 17 or newer, openssl, gzip, a built api-server
 * (`pnpm --filter @workspace/api-server run build`) and DATABASE_URL pointing at
 * a THROWAWAY PostgreSQL database that already has the schema applied. Never
 * point DATABASE_URL at production.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(repoRoot, "scripts/db-restore-verify.sh");
const SOURCE = process.env.DATABASE_URL;
if (!SOURCE) throw new Error("DATABASE_URL must point at a throwaway PostgreSQL database");
if (/neon\.tech/i.test(SOURCE)) throw new Error("Refusing to run against a Neon database. Use a throwaway local database.");
const PORT = Number(process.env.BACKUP_TEST_PORT ?? 18114);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSPHRASE = `test-only-${randomBytes(8).toString("hex")}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backup-restore-"));
const backupFile = path.join(tmp, "backup.sql.gz.enc");
const adminUrl = (db) => { const u = new URL(SOURCE); u.pathname = `/${db}`; return u.toString(); };
const createdDbs = [];
let server;

function psql(url, query) {
  return execFileSync(process.env.PSQL ?? "psql", [url, "-X", "-A", "-t", "-c", query], { encoding: "utf8" }).trim();
}
function newEmptyDb() {
  const name = `restore_${randomBytes(4).toString("hex")}`;
  psql(adminUrl("postgres"), `CREATE DATABASE ${name}`);
  createdDbs.push(name);
  return adminUrl(name);
}
function runVerify(file, target, source, env = {}) {
  const args = [SCRIPT, file, target];
  if (source) args.push(source);
  const r = spawnSync("bash", args, { encoding: "utf8", env: { ...process.env, BACKUP_PASSPHRASE: PASSPHRASE, ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
}
async function register(prefix) {
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: `${prefix}-${randomBytes(3).toString("hex")}@example.com`, password: "correct horse battery staple",
      clinicName: `Drill Clinic ${prefix}`, ownerName: "Drill Doctor", specialty: "Cardiology", whatsappNumber: "+201000000000",
    }),
  });
  assert.equal(res.status, 201, await res.text());
}

before(async () => {
  server = spawn("node", ["artifacts/api-server/dist/index.mjs"], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: "test", PORT: String(PORT), DATABASE_URL: SOURCE, AUTH_TOKEN_SECRET: "test-only-auth-token-secret-0123456789abcdef" },
    stdio: "ignore",
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await fetch(`${BASE}/api/healthz`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error("server did not become healthy");
    await new Promise((r) => setTimeout(r, 250));
  }
  for (const p of ["a", "b", "c"]) await register(p);
  // Same pipeline as .github/workflows/db-backup.yml
  execFileSync("bash", ["-c", `set -euo pipefail; pg_dump --no-owner --no-privileges "$SRC" | gzip | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE > "$OUT"`], {
    env: { ...process.env, SRC: SOURCE, OUT: backupFile, BACKUP_PASSPHRASE: PASSPHRASE },
  });
});

after(() => {
  server?.kill("SIGTERM");
  for (const db of createdDbs) { try { psql(adminUrl("postgres"), `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); } catch { /* best effort */ } }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("the seeded source really has data to restore", () => {
  assert.ok(Number(psql(SOURCE, "select count(*) from users")) >= 3);
  assert.ok(Number(psql(SOURCE, "select count(*) from clinics")) >= 3);
  assert.ok(fs.statSync(backupFile).size > 1000);
});

test("restore into an empty database matches the source: schema, row counts and content", () => {
  const target = newEmptyDb();
  const r = runVerify(backupFile, target, SOURCE);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /RESULT: RESTORE VERIFIED/);
  assert.match(r.out, /schema matches/);
  assert.equal(psql(target, "select count(*) from users"), psql(SOURCE, "select count(*) from users"));
});

test("a wrong passphrase fails and restores nothing", () => {
  const target = newEmptyDb();
  const r = runVerify(backupFile, target, SOURCE, { BACKUP_PASSPHRASE: "not the passphrase" });
  assert.notEqual(r.code, 0);
  assert.equal(psql(target, "select count(*) from information_schema.tables where table_schema='public'"), "0");
});

test("a damaged backup file fails and restores nothing", () => {
  const damaged = path.join(tmp, "damaged.enc");
  const bytes = fs.readFileSync(backupFile);
  fs.writeFileSync(damaged, bytes.subarray(0, Math.floor(bytes.length / 2)));
  const target = newEmptyDb();
  const r = runVerify(damaged, target, SOURCE);
  assert.notEqual(r.code, 0, r.out);
  assert.equal(psql(target, "select count(*) from information_schema.tables where table_schema='public'"), "0");
});

test("it refuses to restore into a database that already has tables", () => {
  const target = newEmptyDb();
  psql(target, "create table keep_me(id int)");
  const r = runVerify(backupFile, target, null);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /not empty/);
  assert.equal(psql(target, "select count(*) from information_schema.tables where table_schema='public'"), "1");
});

test("it notices when the source has data the backup does not have (STRICT fails, STRICT=0 only warns)", () => {
  const first = psql(SOURCE, "select id from users order by id limit 1");
  psql(SOURCE, `update users set name = 'changed after backup' where id = '${first}'`);
  const strict = runVerify(backupFile, newEmptyDb(), SOURCE);
  assert.equal(strict.code, 1, strict.out);
  assert.match(strict.out, /row data differs/);
  const lenient = runVerify(backupFile, newEmptyDb(), SOURCE, { STRICT: "0" });
  assert.equal(lenient.code, 0, lenient.out);
  assert.match(lenient.out, /WARN: row data differs/);
});
