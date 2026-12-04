/**
 * Backup and restore drill, on throwaway data only.
 *
 * Takes a dump the way .github/workflows/db-backup.yml does
 * (pg_dump | gzip | openssl enc), restores it into a brand-new empty database
 * with scripts/db-restore-verify.sh and checks the result. Also checks that the
 * script fails loudly on a wrong passphrase, a damaged file, a non-empty target,
 * a restored copy that differs from the source, a schema that differs while the
 * row counts are identical, and every attempt to make a connection URI look
 * local while pointing somewhere else.
 *
 * Safety: DATABASE_URL must be a LOCAL PostgreSQL (localhost, 127.0.0.1 or ::1)
 * whose database name contains "test". That database is used only as a schema
 * template: the tests copy it into a temporary database, do all their work there,
 * drop it at the end, and print a fingerprint of the template taken before and
 * after the run to show it did not change. Remote hosts, multi-host lists,
 * connection options such as hostaddr/host/service/options, and
 * NODE_ENV=production are all refused before anything connects.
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
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const ALLOWED_PARAMS = new Set(["sslmode", "connect_timeout", "application_name"]);

function assertLocalUrl(url, label) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error(`${label} is not a valid connection URL`); }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(`Refusing to run: ${label} is not a postgresql:// URL.`);
  }
  if (!LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing to run: ${label} points at host "${parsed.hostname}". These tests only run against a local PostgreSQL (localhost, 127.0.0.1 or ::1). Nothing was connected.`);
  }
  for (const key of parsed.searchParams.keys()) {
    if (!ALLOWED_PARAMS.has(key)) {
      throw new Error(`Refusing to run: ${label} uses the connection option "${key}". Only ${[...ALLOWED_PARAMS].join(", ")} are allowed, so a URL cannot look local while pointing at another address.`);
    }
  }
  return parsed;
}

if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
const TEMPLATE_URL = process.env.DATABASE_URL;
if (!TEMPLATE_URL) throw new Error("DATABASE_URL must point at a dedicated local test database");
const templateParsed = assertLocalUrl(TEMPLATE_URL, "DATABASE_URL");
const templateDb = decodeURIComponent(templateParsed.pathname.replace(/^\//, ""));
if (!/test/i.test(templateDb)) {
  throw new Error(`Refusing to run: database "${templateDb}" is not a dedicated test database. Use a name containing "test", for example cs_test.`);
}

const PORT = Number(process.env.BACKUP_TEST_PORT ?? 18114);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSPHRASE = `test-only-${randomBytes(8).toString("hex")}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "backup-restore-"));
const backupFile = path.join(tmp, "backup.sql.gz.enc");
const createdDbs = [];
const syntheticUsers = [];
let server;
let seedDb;
let SEED;
let templateBefore;
let templateAfter;

function adminUrl(db) {
  const u = new URL(TEMPLATE_URL);
  u.pathname = `/${db}`;
  assertLocalUrl(u.toString(), "admin URL");
  return u.toString();
}
function psql(url, query) {
  return execFileSync(process.env.PSQL ?? "psql", [url, "-X", "-A", "-t", "-c", query], { encoding: "utf8" }).trim();
}
function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}
// A stable fingerprint of a whole database: schema plus data plus sequence values.
// The random \restrict token pg_dump 17.6+ writes is filtered out so two dumps of
// the same database compare equal.
function dbFingerprint(url) {
  const cmd = `set -euo pipefail; pg_dump --no-owner --no-privileges "$URL" | grep -v -e '^\\\\restrict' -e '^\\\\unrestrict' | sha256sum`;
  const out = execFileSync("bash", ["-c", cmd], { encoding: "utf8", env: { ...process.env, URL: url } });
  return out.split(/\s+/)[0];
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
  const email = `drill-${prefix}-${randomBytes(3).toString("hex")}@example.com`;
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email, password: "correct horse battery staple",
      clinicName: `Drill Clinic ${prefix}`, ownerName: "Drill Doctor", specialty: "Cardiology", whatsappNumber: "+201000000000",
    }),
  });
  assert.equal(res.status, 201, await res.text());
  const id = psql(SEED, `select id from users where email = ${sqlLiteral(email)}`);
  assert.ok(id, `the registered user ${email} must exist`);
  syntheticUsers.push({ id, email });
}

before(async () => {
  templateBefore = dbFingerprint(TEMPLATE_URL);
  // All work happens in a copy, so the database named in DATABASE_URL is never written to.
  seedDb = `restore_test_seed_${randomBytes(4).toString("hex")}`;
  psql(adminUrl("postgres"), `CREATE DATABASE ${seedDb} TEMPLATE "${templateDb}"`);
  createdDbs.push(seedDb);
  SEED = adminUrl(seedDb);

  server = spawn("node", ["artifacts/api-server/dist/index.mjs"], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: "test", PORT: String(PORT), DATABASE_URL: SEED, AUTH_TOKEN_SECRET: "test-only-auth-token-secret-0123456789abcdef" },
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
    env: { ...process.env, SRC: SEED, OUT: backupFile, BACKUP_PASSPHRASE: PASSPHRASE },
  });
});

after(() => {
  server?.kill("SIGTERM");
  let cleanupError;
  for (const db of createdDbs) {
    try { psql(adminUrl("postgres"), `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); } catch (e) { cleanupError ??= e; }
  }
  const left = psql(adminUrl("postgres"), `select count(*) from pg_database where datname like 'restore\\_test\\_%'`);
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    templateAfter = dbFingerprint(TEMPLATE_URL);
  } catch (e) {
    cleanupError ??= e;
  }
  console.log(`cleanup: temporary databases left behind: ${left}`);
  console.log(`template database "${templateDb}" fingerprint before: ${templateBefore}`);
  console.log(`template database "${templateDb}" fingerprint after:  ${templateAfter}`);
  console.log(`template database unchanged: ${templateBefore === templateAfter ? "YES" : "NO"}`);
  if (left !== "0") cleanupError ??= new Error(`${left} temporary test databases were left behind`);
  if (templateBefore !== templateAfter) cleanupError ??= new Error(`the template database "${templateDb}" changed during the run`);
  if (cleanupError) throw cleanupError;
});

test("the seeded source really has data to restore", () => {
  assert.ok(Number(psql(SEED, "select count(*) from users")) >= 3);
  assert.ok(Number(psql(SEED, "select count(*) from clinics")) >= 3);
  assert.equal(syntheticUsers.length, 3);
  assert.ok(fs.statSync(backupFile).size > 1000);
});

test("restore into an empty database matches the source: schema definitions, row counts and content", () => {
  const target = newEmptyDb();
  const r = runVerify(backupFile, target, SEED);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /RESULT: RESTORE VERIFIED/);
  assert.match(r.out, /schema definitions match/);
  assert.equal(psql(target, "select count(*) from users"), psql(SEED, "select count(*) from users"));
});

test("a wrong passphrase fails and restores nothing", () => {
  const target = newEmptyDb();
  const r = runVerify(backupFile, target, SEED, { BACKUP_PASSPHRASE: "not the passphrase" });
  assert.notEqual(r.code, 0);
  assert.equal(psql(target, "select count(*) from information_schema.tables where table_schema='public'"), "0");
});

test("a damaged backup file fails and restores nothing", () => {
  const damaged = path.join(tmp, "damaged.enc");
  const bytes = fs.readFileSync(backupFile);
  fs.writeFileSync(damaged, bytes.subarray(0, Math.floor(bytes.length / 2)));
  const target = newEmptyDb();
  const r = runVerify(damaged, target, SEED);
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

test("it refuses a target that has objects but no tables", () => {
  const withFunction = newEmptyDb();
  psql(withFunction, "create function keep_me() returns int language sql as 'select 1'");
  const r = runVerify(backupFile, withFunction, null);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /not empty/);
  const withSchema = newEmptyDb();
  psql(withSchema, "create schema keep_me");
  const r2 = runVerify(backupFile, withSchema, null);
  assert.equal(r2.code, 2, r2.out);
  assert.match(r2.out, /not empty/);
  const withSequence = newEmptyDb();
  psql(withSequence, "create sequence keep_me_seq");
  const r3 = runVerify(backupFile, withSequence, null);
  assert.equal(r3.code, 2, r3.out);
  assert.match(r3.out, /not empty/);
});

test("it refuses a database that is not on this machine, before connecting", () => {
  const r = runVerify(backupFile, "postgresql://user:pass@db.example.com:5432/clinic", null);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /is not local/);
  const r2 = runVerify(backupFile, "postgresql://user:pass@10.0.0.5:5432/clinic", null);
  assert.equal(r2.code, 2, r2.out);
  assert.match(r2.out, /is not local/);
});

test("it refuses a local-looking URI that carries an external hostaddr", () => {
  const r = runVerify(backupFile, "postgresql://user:pass@localhost:5432/clinic?hostaddr=8.8.8.8", null);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /hostaddr/);
  assert.match(r.out, /not allowed/);
});

test("it refuses a URI that lists more than one host", () => {
  const r = runVerify(backupFile, "postgresql://user:pass@localhost,db.example.com:5432/clinic", null);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /more than one host/);
});

test("it refuses unexpected connection options such as service and options", () => {
  const svc = runVerify(backupFile, "postgresql://user:pass@localhost:5432/clinic?service=production", null);
  assert.equal(svc.code, 2, svc.out);
  assert.match(svc.out, /service/);
  const opts = runVerify(backupFile, "postgresql://user:pass@localhost:5432/clinic?options=-c%20search_path%3Dpublic", null);
  assert.equal(opts.code, 2, opts.out);
  assert.match(opts.out, /options/);
});

test("it refuses percent-encoded hosts and option names that libpq would decode", () => {
  const encodedList = runVerify(backupFile, "postgresql://user:pass@localhost%2Cdb.example.com:5432/clinic", null);
  assert.equal(encodedList.code, 2, encodedList.out);
  assert.match(encodedList.out, /percent-encoding/);
  const encodedLocalhost = runVerify(backupFile, "postgresql://user:pass@%6cocalhost:5432/clinic", null);
  assert.equal(encodedLocalhost.code, 2, encodedLocalhost.out);
  assert.match(encodedLocalhost.out, /percent-encoding/);
  const encodedParam = runVerify(backupFile, "postgresql://user:pass@localhost:5432/clinic?%68ostaddr=8.8.8.8", null);
  assert.equal(encodedParam.code, 2, encodedParam.out);
  assert.match(encodedParam.out, /hostaddr/);
  assert.match(encodedParam.out, /not allowed/);
  const encodedPort = runVerify(backupFile, "postgresql://user:pass@localhost%3A5432/clinic", null);
  assert.equal(encodedPort.code, 2, encodedPort.out);
  assert.match(encodedPort.out, /percent-encoding/);
});

test("the allowed connection options still work", () => {
  const target = newEmptyDb();
  const url = new URL(target);
  url.searchParams.set("sslmode", "disable");
  url.searchParams.set("connect_timeout", "10");
  const r = runVerify(backupFile, url.toString(), SEED);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /RESULT: RESTORE VERIFIED/);
});

test("libpq environment variables cannot redirect the connection", () => {
  // PGHOSTADDR would win over the hostname inside the URI. The script clears it.
  const target = newEmptyDb();
  const r = runVerify(backupFile, target, SEED, { PGHOSTADDR: "8.8.8.8", PGHOST: "8.8.8.8", PGSERVICE: "nope" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /RESULT: RESTORE VERIFIED/);
});

test("a schema difference with identical row counts is caught", () => {
  const defaultBefore = psql(SEED, "select coalesce(column_default,'') from information_schema.columns where table_schema='public' and table_name='users' and column_name='name'");
  psql(SEED, "create index drill_extra_idx on users (email)");
  psql(SEED, "alter table users alter column name set default 'drill-default'");
  try {
    const r = runVerify(backupFile, newEmptyDb(), SEED);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /schema definitions differ/);
    assert.match(r.out, /drill_extra_idx/);
    assert.match(r.out, /drill-default/);
    assert.doesNotMatch(r.out, /row data differs/);
  } finally {
    psql(SEED, "drop index if exists drill_extra_idx");
    psql(SEED, defaultBefore ? `alter table users alter column name set default ${defaultBefore}` : "alter table users alter column name drop default");
  }
});

test("it notices when the source has data the backup does not have (STRICT fails, STRICT=0 only warns)", () => {
  const user = syntheticUsers[0];
  assert.ok(user, "a synthetic user created by this test must be available");
  const originalName = psql(SEED, `select name from users where id = ${sqlLiteral(user.id)}`);
  try {
    psql(SEED, `update users set name = 'changed after backup' where id = ${sqlLiteral(user.id)}`);
    const strict = runVerify(backupFile, newEmptyDb(), SEED);
    assert.equal(strict.code, 1, strict.out);
    assert.match(strict.out, /row data differs/);
    const lenient = runVerify(backupFile, newEmptyDb(), SEED, { STRICT: "0" });
    assert.equal(lenient.code, 0, lenient.out);
    assert.match(lenient.out, /WARN: row data differs/);
  } finally {
    psql(SEED, `update users set name = ${sqlLiteral(originalName)} where id = ${sqlLiteral(user.id)}`);
  }
  assert.equal(psql(SEED, `select name from users where id = ${sqlLiteral(user.id)}`), originalName, "the synthetic user's name must be restored");
});
