import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, createHmac } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const PORT = Number(process.env.CODE_TEST_PORT ?? 18300);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error("Use a throwaway PostgreSQL DATABASE_URL");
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

async function registerClinic(prefix) {
  const email = `${prefix}-${Date.now()}-${randomBytes(3).toString("hex")}@example.com`;
  const res = await api("/auth/register", {
    method: "POST",
    body: {
      email,
      password: "correct horse battery staple",
      clinicName: "Patient Code Clinic",
      ownerName: "Test Owner",
      specialty: "Cardiology",
      whatsappNumber: "+201000000000",
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const clinic = sql(`select clinic_id from users where id='${res.json.user.id}'`);
  sql(`update clinics set status='active' where id='${clinic}'`);
  return { token: res.json.token, clinic };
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
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      throw new Error(`server did not become healthy. Log:\n${serverLog}`);
    }
    if (server.exitCode !== null) {
      throw new Error(
        `server exited with ${server.exitCode}. Log:\n${serverLog}`,
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }
});

after(() => {
  server?.kill("SIGTERM");
});

function createPatient(clinic, token, name) {
  return api(`/clinics/${clinic}/patients`, {
    method: "POST",
    token,
    body: { name, phone: "01000000000", age: 30 },
  });
}

test("concurrent registrations in one clinic get distinct patient codes", async () => {
  const { token, clinic } = await registerClinic("codes-burst");
  const burst = 12;

  // All twelve requests are in flight together, which is what used to hand the
  // same next code to more than one patient.
  const responses = await Promise.all(
    Array.from({ length: burst }, (_, i) =>
      createPatient(clinic, token, `Burst Patient ${i + 1}`),
    ),
  );

  const failed = responses.filter((r) => r.status !== 201);
  assert.equal(failed.length, 0, JSON.stringify(failed.map((r) => r.json)));

  const codes = responses.map((r) => r.json.code);
  assert.equal(
    new Set(codes).size,
    burst,
    `duplicate patient codes: ${JSON.stringify(codes)}`,
  );

  const expected = Array.from(
    { length: burst },
    (_, i) => `PT-${String(i + 1).padStart(4, "0")}`,
  );
  assert.deepEqual([...codes].sort(), expected);

  const stored = sql(
    `select count(*) from patients where clinic_id='${clinic}' and code like 'PT-%'`,
  );
  assert.equal(Number(stored), burst);
});

test("the next registration continues after the burst", async () => {
  const { token, clinic } = await registerClinic("codes-next");
  for (let i = 0; i < 3; i++) {
    const r = await createPatient(clinic, token, `Sequential ${i + 1}`);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.code, `PT-000${i + 1}`);
  }
  const fourth = await createPatient(clinic, token, "Sequential 4");
  assert.equal(fourth.status, 201, JSON.stringify(fourth.json));
  assert.equal(fourth.json.code, "PT-0004");
});

test("codes stay numeric past PT-9999", async () => {
  const { token, clinic } = await registerClinic("codes-big");
  sql(
    `insert into patients(id,clinic_id,code,name,phone,status) values('${clinic}-legacy','${clinic}','PT-9999','Legacy','01000000000','registered')`,
  );
  const r = await createPatient(clinic, token, "After Legacy");
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.code, "PT-10000");
});
