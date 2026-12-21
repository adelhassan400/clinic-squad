import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A5: money and time inputs must be validated at the API, not trusted from the
// client. These tests drive the real API against a throwaway PostgreSQL.

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const PORT = Number(process.env.VALIDATION_TEST_PORT ?? 18110);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error("Use a throwaway PostgreSQL DATABASE_URL");

let server;
let serverLog = "";
let owner;
let clinic;
let patient;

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

function uniqueEmail(prefix) {
  return `${prefix}-${Date.now()}-${randomBytes(3).toString("hex")}@example.com`;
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
      // The visit routes only exist with the gate on; the payment validation
      // lives behind it.
      VISITS_GATE_ENABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));

  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/api/healthz`);
      if (res.ok) break;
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

  const email = uniqueEmail("a5");
  const registered = await api("/auth/register", {
    method: "POST",
    body: {
      email,
      password: "correct horse battery staple",
      clinicName: "A5 Validation Clinic",
      ownerName: "Test Doctor",
      specialty: "Cardiology",
      whatsappNumber: "+201000000000",
    },
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.json));
  owner = { token: registered.json.token, userId: registered.json.user.id };
  clinic = sql(`select clinic_id from users where id='${owner.userId}'`);
  // New clinics start pending_approval; activate directly for the test run.
  sql(`update clinics set status='active' where id='${clinic}'`);

  const created = await api(`/clinics/${clinic}/patients`, {
    method: "POST",
    token: owner.token,
    body: { name: "A5 Patient", phone: "01000000000", age: 30 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  patient = created.json;
});

after(() => {
  server?.kill("SIGTERM");
});

const appointment = (overrides = {}) => ({
  patientId: patient.id,
  date: "2026-12-20",
  time: "10:00",
  type: "New Consultation",
  ...overrides,
});

test("an appointment with an impossible time is rejected", async () => {
  for (const time of ["25:00", "10:75", "9:30", "abc", ""]) {
    const res = await api(`/clinics/${clinic}/appointments`, {
      method: "POST",
      token: owner.token,
      body: appointment({ time }),
    });
    assert.equal(res.status, 400, `time "${time}" should be rejected, got ${res.status}`);
  }
});

test("an appointment with a negative fee is rejected", async () => {
  const res = await api(`/clinics/${clinic}/appointments`, {
    method: "POST",
    token: owner.token,
    body: appointment({ fee: -50 }),
  });
  assert.equal(res.status, 400);
});

test("an appointment with a valid time and fee is still accepted", async () => {
  const res = await api(`/clinics/${clinic}/appointments`, {
    method: "POST",
    token: owner.token,
    body: appointment({ time: "09:30", fee: 200 }),
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.time, "09:30");
});

test("updating an appointment cannot move it to an impossible time or negative fee", async () => {
  const created = await api(`/clinics/${clinic}/appointments`, {
    method: "POST",
    token: owner.token,
    body: appointment({ time: "11:15" }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));

  const badTime = await api(`/clinics/${clinic}/appointments/${created.json.id}`, {
    method: "PUT",
    token: owner.token,
    body: { time: "24:00" },
  });
  assert.equal(badTime.status, 400);

  const badFee = await api(`/clinics/${clinic}/appointments/${created.json.id}`, {
    method: "PUT",
    token: owner.token,
    body: { fee: -1 },
  });
  assert.equal(badFee.status, 400);
});

test("a finance record with a negative or zero amount is rejected", async () => {
  for (const amount of [-100, 0, -0.01]) {
    const res = await api(`/clinics/${clinic}/finances`, {
      method: "POST",
      token: owner.token,
      body: { type: "income", category: "clinic", amount, description: "A5 test", date: "2026-12-15" },
    });
    assert.equal(res.status, 400, `amount ${amount} should be rejected, got ${res.status}`);
  }
});

test("a finance record with a positive amount is still accepted", async () => {
  const res = await api(`/clinics/${clinic}/finances`, {
    method: "POST",
    token: owner.token,
    body: { type: "income", category: "clinic", amount: 150.5, description: "A5 test", date: "2026-12-15" },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.amount, 150.5);
});

test("a visit payment with a negative or zero amount is rejected before any lookup", async () => {
  for (const amount of [-5, 0]) {
    const res = await api(`/clinics/${clinic}/visits/not-a-real-visit/payments`, {
      method: "POST",
      token: owner.token,
      body: { amount, method: "cash" },
    });
    assert.equal(res.status, 400, `amount ${amount} should be rejected, got ${res.status}`);
    assert.equal(res.json?.code, "invalid_amount");
  }
});
