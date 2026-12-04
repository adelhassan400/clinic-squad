/**
 * Backup and restore drill, on throwaway data only.
 *
 * Takes a dump the way .github/workflows/db-backup.yml does
 * (pg_dump | gzip | openssl enc), restores it into a brand-new empty database
 * with scripts/db-restore-verify.sh and checks the result. Also checks that the
 * script fails loudly on a wrong passphrase, a damaged file, a non-empty target,
 * a restored copy that differs from the source, and a schema that differs while
 * the row counts are identical.
 *
 * Safety: this file refuses to run anywhere but a LOCAL PostgreSQL (localhost,
 * 127.0.0.1 or ::1) in a database whose name contains "test". It refuses remote
 * hosts, production-looking names and NODE_ENV=production, and it deletes the
 * synthetic rows and the temporary databases it created before it exits.
 *
 * Prerequisites: pg_dump and psql 17 or newer, openssl, gzip, a built api-server
 * (`pnpm --filter @workspace/api-server run build`) and DATABASE_URL pointing at
 * a dedicated local test database that already has the schema applied.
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

// --- safety guards: local, dedicated test database only ---------------------
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
function assertLocal(url, label) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error(`${label} is not a valid connection URL`); }
  if (!LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error(`Refusing to run: ${label} points at host "${parsed.hostname}". These tests only run against a local PostgreSQL (localhost, 127.0.0.1 or ::1). Nothing was connected.`);
  }
  return parsed;
}
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
const SOURCE = process.env.DATABASE_URL;
if (!SOURCE) throw new Error("DATABASE_URL must point at a dedicated local test database");
const sourceParsed = assertLocal(SOURCE, "DATABASE_URL");
const sourceDb = decodeURIComponent(sourceParsed.pathname.replace(/^\//, ""));
if (!/test/i.test(sourceDb)) {
  throw new Error(`Refusing to run: database "${sourceDb}" is not a dedicated test database. Use a name containing "test", for example cs_test.`);
}

const PORT = Number(process.env.BACKUP_TEST_PORT ?? 18114);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSPHRASE = `test-only-${randomBytes(8).toString("hex")}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backup-restore-"));
const backupFile = path.join(tmp, "backup.sql.gz.enc");
const createdDbs = [];
let server;

function adminUrl(db) {
  const u = new URL(SOURCE);
  u.pathname = `/${db}`;
  assertLocal(u.toString(), "admin URL");
  return u.toString();
}
function psql(url, query) {
  return execFileSync(process.env.PSQL ?? "psql", [url, "-X", "-A", "-t", "-c", query], { encoding: "utf8" }).trim();
}
function newEmptyDb() {
  const name = `restore_test_${randomBytes(4).toString("hex")}`;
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
      email: `drill-${prefix}-${randomBytes(3).toString("hex")}@example.com`, password: "correct horse battery staple",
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
  let cleanupError;
  try {
    psql(SOURCE, "delete from users where email like 'drill-%@example.com'");
    psql(SOURCE, "delete from clinics where name like 'Drill Clinic %'");
    const users = psql(SOURCE, "select count(*) from users where email like 'drill-%@example.com'");
    const clinics = psql(SOURCE, "select count(*) from clinics where name like 'Drill Clinic %'");
    console.log(`cleanup: synthetic rows left behind: users=${users} clinics=${clinics}`);
    if (users !== "0" || clinics !== "0") cleanupError = new Error(`synthetic rows were left behind: users=${users} clinics=${clinics}`);
  } catch (e) {
    cleanupError = e;
  }
  for (const db of createdDbs) { try { psql(adminUrl("postgres"), `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); } catch { /* best effort */ } }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (cleanupError) throw cleanupError;
});

test("the seeded source really has data to restore", () => {
  assert.ok(Number(psql(SOURCE, "select count(*) from users")) >= 3);
  assert.ok(Number(psql(SOURCE, "select count(*) from clinics")) >= 3);
  assert.ok(fs.statSync(backupFile).size > 1000);
});

test("restore into an empty database matches the source: schema definitions, row counts and content", () => {
  const target = newEmptyDb();
  const r = runVerify(backupFile, target, SOURCE);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /RESULT: RESTORE VERIFIED/);
  assert.match(r.out, /schema definitions match/);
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

test("it refuses a database that is not on this machine, before connecting", () => {
  const r = runVerify(backupFile, "postgresql://user:pass@db.example.com:5432/clinic", null);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /is not local/);
  const r2 = runVerify(backupFile, "postgresql://user:pass@10.0.0.5:5432/clinic", null);
  assert.equal(r2.code, 2, r2.out);
  assert.match(r2.out, /is not local/);
});

test("a schema difference with identical row counts is caught", () => {
  const defaultBefore = psql(SOURCE, "select coalesce(column_default,'') from information_schema.columns where table_schema='public' and table_name='users' and column_name='name'");
  psql(SOURCE, "create index drill_extra_idx on users (email)");
  psql(SOURCE, "alter table users alter column name set default 'drill-default'");
  try {
    const r = runVerify(backupFile, newEmptyDb(), SOURCE);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /schema definitions differ/);
    assert.match(r.out, /drill_extra_idx/);
    assert.match(r.out, /drill-default/);
    assert.doesNotMatch(r.out, /row data differs/);
  } finally {
    psql(SOURCE, "drop index if exists drill_extra_idx");
    psql(SOURCE, defaultBefore ? `alter table users alter column name set default ${defaultBefore}` : "alter table users alter column name drop default");
  }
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
