/**
 * Trial-clock regression tests: the 15-day trial starts at ACTIVATION, not
 * at registration.
 *
 *   - register leaves clinics.trial_end_date NULL (pending_approval);
 *   - a pending clinic owner can still log in (NULL end date is not treated
 *     as an expired trial);
 *   - superadmin activate sets trial_end_date to activation + 15 days;
 *   - activating again does NOT move the end date (no silent extension).
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, PostgreSQL
 * with the schema applied (drizzle-kit push), and DATABASE_URL pointing at a
 * throwaway database. Run via `pnpm run test:security`.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.TRIAL_TEST_PORT ?? 18100);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must point at a throwaway PostgreSQL database to run these tests",
  );
}

let server;
let serverLog = "";

function sql(query) {
  return execFileSync("psql", [DATABASE_URL, "-X", "-A", "-t", "-c", query], {
    encoding: "utf8",
  }).trim();
}

async function api(pathname, { method = "GET", token, body } = {}) {
  const res = await fetch(`${BASE}/api${pathname}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // leave json null
  }
  return { status: res.status, json };
}

function scryptHash(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

before(async () => {
  server = spawn("node", ["artifacts/api-server/dist/index.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(PORT),
      DATABASE_URL,
      AUTH_TOKEN_SECRET: SECRET,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));

  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/api/healthz`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      throw new Error(`server did not become healthy. Log:\n${serverLog}`);
    }
    if (server.exitCode !== null) {
      throw new Error(`server exited with ${server.exitCode}. Log:\n${serverLog}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
});

after(() => {
  server?.kill("SIGTERM");
});

test("trial clock starts at activation, not registration", async () => {
  const suffix = `${Date.now()}${randomBytes(2).toString("hex")}`;
  const ownerEmail = `trial-owner-${suffix}@example.com`;
  const superEmail = `trial-super-${suffix}@example.com`;

  // 1. Register: pending_approval with a NULL trial end date.
  const registerRes = await api("/auth/register", {
    method: "POST",
    body: {
      email: ownerEmail,
      password: "correct horse battery staple",
      clinicName: "Trial Clock Clinic",
      ownerName: "Trial Doctor",
      specialty: "Cardiology",
      whatsappNumber: "+201000000000",
    },
  });
  assert.equal(registerRes.status, 201, `register failed: ${JSON.stringify(registerRes.json)}`);
  assert.equal(registerRes.json.clinic.status, "pending_approval");
  assert.equal(registerRes.json.clinic.trialEndDate, null);
  const clinicId = registerRes.json.clinic.id;
  assert.equal(
    sql(`SELECT trial_end_date IS NULL FROM clinics WHERE id = '${clinicId}'`),
    "t",
    "trial_end_date must be NULL right after registration",
  );

  // 2. The pending owner can still log in: NULL end date is not an expired trial.
  const loginRes = await api("/auth/login", {
    method: "POST",
    body: { email: ownerEmail, password: "correct horse battery staple" },
  });
  assert.equal(loginRes.status, 200, `pending login failed: ${JSON.stringify(loginRes.json)}`);
  assert.equal(loginRes.json.clinic.trialEndDate, null);

  // 3. Superadmin activates: trial end becomes activation + 15 days.
  sql(
    `INSERT INTO users (id, email, password_hash, name, role, clinic_id, is_blocked, email_verified_at) VALUES ('${randomBytes(16).toString("hex")}', '${superEmail}', '${scryptHash("super-pass-123")}', 'Trial Superadmin', 'superadmin', 'platform', false, now())`,
  );
  const superLogin = await api("/auth/login", {
    method: "POST",
    body: { email: superEmail, password: "super-pass-123" },
  });
  assert.equal(superLogin.status, 200, `superadmin login failed: ${JSON.stringify(superLogin.json)}`);

  const beforeActivate = Date.now();
  const activateRes = await api(`/admin/clinics/${clinicId}/activate`, {
    method: "POST",
    token: superLogin.json.token,
  });
  assert.equal(activateRes.status, 200, `activate failed: ${JSON.stringify(activateRes.json)}`);
  assert.equal(activateRes.json.status, "active");
  const trialEnd = new Date(activateRes.json.trialEndDate).getTime();
  const fifteenDaysMs = 15 * 24 * 60 * 60 * 1000;
  assert.ok(
    trialEnd >= beforeActivate + fifteenDaysMs - 10_000 &&
      trialEnd <= Date.now() + fifteenDaysMs + 10_000,
    `trial end ${new Date(trialEnd).toISOString()} is not activation + 15d`,
  );

  // 4. A second activate keeps the original end date (no silent extension).
  const reactivateRes = await api(`/admin/clinics/${clinicId}/activate`, {
    method: "POST",
    token: superLogin.json.token,
  });
  assert.equal(reactivateRes.status, 200);
  assert.equal(
    new Date(reactivateRes.json.trialEndDate).getTime(),
    trialEnd,
    "re-activation must not move the trial end date",
  );
});
