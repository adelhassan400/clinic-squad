/**
 * Permanent delete restriction on the SQLite test server.
 *
 * The Playwright E2E suite runs against artifacts/api-server/src/local-sqlite.ts,
 * so that server has to refuse permanent deletion exactly like the PostgreSQL
 * API does: 403 with code PERMANENT_DELETE_DISABLED, and no row touched.
 * Cancelling stays a status change through PUT.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`.
 * Runs on a throwaway SQLite file in a temp directory, never on real data.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.SQLITE_DELETE_TEST_PORT ?? 18103);
const BASE = `http://127.0.0.1:${PORT}`;
const CLINIC = "local-demo-clinic";

let server;
let serverLog = "";
let dbDir;
let token;

async function api(pathname, { method = "GET", body } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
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

async function waitForServer() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const res = await fetch(`${BASE}/api/healthz`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`SQLite test server did not start. Log:\n${serverLog.slice(-2000)}`);
}

async function listAppointments() {
  const res = await api(`/api/clinics/${CLINIC}/appointments`);
  assert.equal(res.status, 200, "list appointments");
  return res.json?.data ?? res.json;
}

before(async () => {
  dbDir = mkdtempSync(path.join(tmpdir(), "cs-sqlite-delete-"));
  server = spawn(process.execPath, [path.join(repoRoot, "artifacts/api-server/dist/index.mjs")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      DATABASE_PROVIDER: "sqlite",
      SQLITE_DATABASE_PATH: path.join(dbDir, "test.sqlite"),
      PORT: String(PORT),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => {
    serverLog += String(chunk);
  });
  server.stderr.on("data", (chunk) => {
    serverLog += String(chunk);
  });

  await waitForServer();

  const login = await api("/api/auth/login", {
    method: "POST",
    body: { email: "admin@demo.com", password: "demo1234" },
  });
  assert.equal(login.status, 200, `demo admin login failed. Log:\n${serverLog.slice(-2000)}`);
  token = login.json.token;
});

after(() => {
  server?.kill("SIGTERM");
  if (dbDir) rmSync(dbDir, { recursive: true, force: true });
});

test("DELETE on the SQLite test server is refused and changes no row", async () => {
  const patient = await api(`/api/clinics/${CLINIC}/patients`, {
    method: "POST",
    body: { name: "Synthetic SQLite Patient", phone: "01000000123", age: 30 },
  });
  assert.equal(patient.status, 201, "create patient");
  const patientId = patient.json.id;

  const created = await api(`/api/clinics/${CLINIC}/appointments`, {
    method: "POST",
    body: { patientId, date: "2031-03-04", time: "10:45", type: "New Consultation" },
  });
  assert.equal(created.status, 201, "create appointment");
  const appointmentId = created.json.id;

  const before = await listAppointments();
  const beforeRow = before.find((row) => row.id === appointmentId);
  assert.ok(beforeRow, "appointment is listed before the delete");
  assert.equal(beforeRow.status, "scheduled");

  const refused = await api(`/api/clinics/${CLINIC}/appointments/${appointmentId}`, { method: "DELETE" });
  assert.equal(refused.status, 403, "DELETE must be refused");
  assert.equal(refused.json.error, "Permanent deletion is disabled");
  assert.equal(refused.json.code, "PERMANENT_DELETE_DISABLED");

  const after = await listAppointments();
  assert.equal(after.length, before.length, "no appointment row was removed");
  const afterRow = after.find((row) => row.id === appointmentId);
  assert.ok(afterRow, "the appointment still exists after the refused delete");
  assert.equal(afterRow.status, "scheduled", "status was not changed by the refused delete");
  assert.equal(afterRow.date, beforeRow.date);
  assert.equal(afterRow.time, beforeRow.time);
});

test("cancelling by status still works and the row survives another refused delete", async () => {
  const patient = await api(`/api/clinics/${CLINIC}/patients`, {
    method: "POST",
    body: { name: "Synthetic SQLite Cancel", phone: "01000000456", age: 27 },
  });
  assert.equal(patient.status, 201, "create patient");
  const patientId = patient.json.id;

  const created = await api(`/api/clinics/${CLINIC}/appointments`, {
    method: "POST",
    body: { patientId, date: "2031-03-05", time: "12:15", type: "Follow-up" },
  });
  assert.equal(created.status, 201, "create appointment");
  const appointmentId = created.json.id;

  const cancelled = await api(`/api/clinics/${CLINIC}/appointments/${appointmentId}`, {
    method: "PUT",
    body: { status: "cancelled" },
  });
  assert.equal(cancelled.status, 200, "PUT cancel");
  assert.equal(cancelled.json.status, "cancelled");

  const refusedAgain = await api(`/api/clinics/${CLINIC}/appointments/${appointmentId}`, { method: "DELETE" });
  assert.equal(refusedAgain.status, 403, "DELETE stays refused after cancelling");

  const rows = await listAppointments();
  const row = rows.find((entry) => entry.id === appointmentId);
  assert.ok(row, "the cancelled appointment is still there");
  assert.equal(row.status, "cancelled", "the refused delete did not touch the cancelled row");
});
