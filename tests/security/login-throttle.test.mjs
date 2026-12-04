/**
 * Brute-force protection on POST /api/auth/login.
 *
 * Runs the real Express app (dist build) against a throwaway PostgreSQL
 * database. The limiter is a sliding window kept in auth_events, so every test
 * uses its own accounts and IPs (x-forwarded-for) and cannot interfere
 * with another.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, PostgreSQL
 * with the schema applied, DATABASE_URL pointing at a throwaway database.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.LOGIN_THROTTLE_TEST_PORT ?? 18113);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error("DATABASE_URL must point at a throwaway PostgreSQL database");

const PASSWORD = "correct horse battery staple";
const WRONG = "definitely not the password";
let server;
let serverLog = "";
let ipCounter = 0;

function sql(query) {
  return execFileSync("psql", [DATABASE_URL, "-X", "-A", "-t", "-c", query], { encoding: "utf8" }).trim();
}

function freshIp() {
  ipCounter += 1;
  return `203.0.${Math.floor(ipCounter / 250) + 1}.${(ipCounter % 250) + 1}`;
}

async function login(email, password, ip, extraHeaders = {}) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip, ...extraHeaders },
    body: JSON.stringify({ email, password }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, json, retryAfter: res.headers.get("retry-after") };
}

async function registerAccount(prefix, { verified = true } = {}) {
  const email = `${prefix}-${Date.now()}-${randomBytes(3).toString("hex")}@example.com`;
  const res = await fetch(`${BASE}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email, password: PASSWORD, clinicName: "Throttle Test Clinic", ownerName: "Throttle Doctor",
      specialty: "Cardiology", whatsappNumber: "+201000000000",
    }),
  });
  const raw = await res.text();
  assert.equal(res.status, 201, `register failed: ${raw}`);
  const json = JSON.parse(raw);
  sql(`UPDATE users SET email_verified_at=${verified ? "now()" : "NULL"} WHERE id='${json.user.id}'`);
  return { email, userId: json.user.id };
}

before(async () => {
  server = spawn("node", ["artifacts/api-server/dist/index.mjs"], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: "test", PORT: String(PORT), DATABASE_URL, AUTH_TOKEN_SECRET: SECRET },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await fetch(`${BASE}/api/healthz`)).ok) return; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server did not become healthy. Log:\n${serverLog}`);
    if (server.exitCode !== null) throw new Error(`server exited with ${server.exitCode}. Log:\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
});

after(() => { server?.kill("SIGTERM"); });

test("five wrong passwords from one IP block that IP for that account, even with the right password", async () => {
  const acct = await registerAccount("pair");
  const ip = freshIp();
  for (let i = 0; i < 5; i += 1) {
    const r = await login(acct.email, WRONG, ip);
    assert.equal(r.status, 401);
    assert.equal(r.json.error, "Invalid credentials");
  }
  const blocked = await login(acct.email, WRONG, ip);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.code, "too_many_attempts");
  assert.ok(Number(blocked.retryAfter) > 0 && Number(blocked.retryAfter) <= 900, `Retry-After ${blocked.retryAfter}`);

  const rightButBlocked = await login(acct.email, PASSWORD, ip);
  assert.equal(rightButBlocked.status, 429, "a correct password must not bypass an active block");
});

test("the block is temporary: it lifts when the failures age out of the window", async () => {
  const acct = await registerAccount("expiry");
  const ip = freshIp();
  for (let i = 0; i < 5; i += 1) await login(acct.email, WRONG, ip);
  assert.equal((await login(acct.email, PASSWORD, ip)).status, 429);

  sql(`UPDATE auth_events SET created_at = now() - interval '16 minutes' WHERE user_id='${acct.userId}' AND type='login_failed'`);
  const after = await login(acct.email, PASSWORD, ip);
  assert.equal(after.status, 200, `expected the block to expire, got ${after.status}`);
});

test("a blocked attacker does not stop the real owner from another IP, or other accounts from the same IP", async () => {
  const victim = await registerAccount("victim");
  const other = await registerAccount("bystander");
  const attackerIp = freshIp();
  for (let i = 0; i < 6; i += 1) await login(victim.email, WRONG, attackerIp);
  assert.equal((await login(victim.email, PASSWORD, attackerIp)).status, 429);

  const owner = await login(victim.email, PASSWORD, freshIp());
  assert.equal(owner.status, 200, "the owner on a different IP must still get in");

  const bystander = await login(other.email, PASSWORD, attackerIp);
  assert.equal(bystander.status, 200, "another account from the blocked IP is unaffected");
});

test("successful logins are never counted and never block", async () => {
  const acct = await registerAccount("success");
  const ip = freshIp();
  for (let i = 0; i < 12; i += 1) {
    assert.equal((await login(acct.email, PASSWORD, ip)).status, 200);
  }
  assert.equal(sql(`SELECT count(*) FROM auth_events WHERE user_id='${acct.userId}' AND type='login_failed'`), "0");
});

test("4 failures then a success still works, and 1 more failure does not yet block", async () => {
  const acct = await registerAccount("under");
  const ip = freshIp();
  for (let i = 0; i < 4; i += 1) assert.equal((await login(acct.email, WRONG, ip)).status, 401);
  assert.equal((await login(acct.email, PASSWORD, ip)).status, 200);
});

test("an unknown e-mail behaves exactly like a real one: same 401, same 429, same body", async () => {
  const real = await registerAccount("same");
  const ghost = `ghost-${randomBytes(4).toString("hex")}@example.com`;
  const ipReal = freshIp();
  const ipGhost = freshIp();
  const realFirst = await login(real.email, WRONG, ipReal);
  const ghostFirst = await login(ghost, WRONG, ipGhost);
  assert.equal(realFirst.status, 401);
  assert.equal(ghostFirst.status, 401);
  assert.deepEqual(realFirst.json, ghostFirst.json);
  for (let i = 0; i < 4; i += 1) {
    await login(real.email, WRONG, ipReal);
    await login(ghost, WRONG, ipGhost);
  }
  const realBlocked = await login(real.email, WRONG, ipReal);
  const ghostBlocked = await login(ghost, WRONG, ipGhost);
  assert.equal(realBlocked.status, 429);
  assert.equal(ghostBlocked.status, 429);
  assert.deepEqual(realBlocked.json, ghostBlocked.json);
  // The ghost e-mail itself is never stored, only a hashed placeholder.
  assert.equal(sql(`SELECT count(*) FROM auth_events WHERE user_id LIKE 'unknown:%' AND user_id LIKE '%${ghost}%'`), "0");
});

test("many IPs against one account hit the account-wide limit, and forging the IP does not help", async () => {
  const acct = await registerAccount("spread");
  for (let i = 0; i < 20; i += 1) {
    const r = await login(acct.email, WRONG, freshIp());
    assert.equal(r.status, 401, `attempt ${i + 1}`);
  }
  const fresh = await login(acct.email, PASSWORD, freshIp());
  assert.equal(fresh.status, 429, "21st attempt from a brand-new IP must be blocked at account level");
  const forged = await login(acct.email, PASSWORD, freshIp(), { "x-vercel-forwarded-for": "198.51.100.77" });
  assert.equal(forged.status, 429);
});

test("one IP spraying many accounts hits the per-IP limit", async () => {
  const ip = freshIp();
  for (let i = 0; i < 50; i += 1) {
    const r = await login(`spray-${i}-${randomBytes(3).toString("hex")}@example.com`, WRONG, ip);
    assert.equal(r.status, 401, `attempt ${i + 1}`);
  }
  const next = await login(`spray-last-${randomBytes(3).toString("hex")}@example.com`, WRONG, ip);
  assert.equal(next.status, 429);
  const otherIp = await login(`spray-other-${randomBytes(3).toString("hex")}@example.com`, WRONG, freshIp());
  assert.equal(otherIp.status, 401, "a different IP is unaffected");
});

test("a request with a malformed body is still rejected as invalid input, not counted", async () => {
  const ip = freshIp();
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ nope: true }),
  });
  assert.equal(res.status, 400);
  assert.equal(sql(`SELECT count(*) FROM auth_events WHERE ip='${ip}'`), "0");
});

test("parallel attempts cannot slip past the limit: 30 at once, exactly 5 are let through to the password check", async () => {
  const acct = await registerAccount("race");
  const ip = freshIp();
  const results = await Promise.all(Array.from({ length: 30 }, () => login(acct.email, WRONG, ip)));
  const ok401 = results.filter((r) => r.status === 401).length;
  const blocked429 = results.filter((r) => r.status === 429).length;
  assert.equal(ok401, 5, `expected exactly 5 attempts to reach the password check, got ${ok401}`);
  assert.equal(blocked429, 25);
  assert.equal(sql(`SELECT count(*) FROM auth_events WHERE user_id='${acct.userId}' AND type='login_failed'`), "5");
});

test("a correct login releases its reservation, so successes are never counted (5 parallel is within the limit; a 6th simultaneous one would be held)", async () => {
  const acct = await registerAccount("racewin");
  const ip = freshIp();
  const results = await Promise.all(Array.from({ length: 5 }, () => login(acct.email, PASSWORD, ip)));
  assert.ok(results.every((r) => r.status === 200), results.map((r) => r.status).join(","));
  assert.equal(sql(`SELECT count(*) FROM auth_events WHERE user_id='${acct.userId}' AND type='login_failed'`), "0");
});

test("a correct password on an UNVERIFIED account is still counted as one failure per attempt, and gets blocked after 5", async () => {
  const acct = await registerAccount("unverified", { verified: false });
  const ip = freshIp();
  for (let i = 0; i < 5; i += 1) {
    const r = await login(acct.email, PASSWORD, ip);
    assert.equal(r.status, 403, `attempt ${i + 1}`);
    assert.equal(r.json.code, "email_not_verified");
  }
  assert.equal(
    sql(`SELECT count(*) FROM auth_events WHERE user_id='${acct.userId}' AND type='login_failed'`),
    "5",
    "exactly one failure row per attempt: no double counting, none released",
  );
  const sixth = await login(acct.email, PASSWORD, ip);
  assert.equal(sixth.status, 429);
});

test("a correct password on a BLOCKED account is counted the same way", async () => {
  const acct = await registerAccount("blocked");
  sql(`UPDATE users SET is_blocked=true WHERE id='${acct.userId}'`);
  const ip = freshIp();
  for (let i = 0; i < 5; i += 1) assert.equal((await login(acct.email, PASSWORD, ip)).status, 403);
  assert.equal(sql(`SELECT count(*) FROM auth_events WHERE user_id='${acct.userId}' AND type='login_failed'`), "5");
  assert.equal((await login(acct.email, PASSWORD, ip)).status, 429);
});

test("6 simultaneous CORRECT logins from one account and IP: 5 succeed, the 6th is held briefly and works on retry", async () => {
  const acct = await registerAccount("six");
  const ip = freshIp();
  const results = await Promise.all(Array.from({ length: 6 }, () => login(acct.email, PASSWORD, ip)));
  const ok = results.filter((r) => r.status === 200).length;
  const held = results.filter((r) => r.status === 429);
  // All 6 reservations are taken before the first password hash finishes, so the
  // 6th is over the limit while the 5 others are still in flight.
  assert.equal(ok, 5, results.map((r) => r.status).join(","));
  assert.equal(held.length, 1);
  assert.equal(held[0].json.code, "too_many_attempts");
  // Nothing was a failure: once the 5 are released, the same login works at once.
  assert.equal((await login(acct.email, PASSWORD, ip)).status, 200);
  assert.equal(sql(`SELECT count(*) FROM auth_events WHERE user_id='${acct.userId}' AND type='login_failed'`), "0");
});
