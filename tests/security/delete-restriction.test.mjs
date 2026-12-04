/**
 * Permanent deletion is disabled (PR "restrict permanent deletion").
 *
 * Runs the real Express app (artifacts/api-server/dist/index.mjs) against a
 * throwaway PostgreSQL database and proves, on the backend rather than the UI:
 *   - DELETE on patients, appointments, prescriptions and lab results answers
 *     403 for every clinic role, superadmin included, and removes nothing;
 *   - other tenants and anonymous callers are still refused;
 *   - deactivating a team member and revoking an invitation still work.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, PostgreSQL with the
 * schema applied (drizzle-kit push), DATABASE_URL pointing at a throwaway database.
 * Synthetic data only. Never production data. Run via `pnpm run test:security`.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.DELETE_POLICY_TEST_PORT ?? 18102);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL must point at a throwaway PostgreSQL database to run these tests");
}

let server;
let serverLog = "";

function sql(query) {
  return execFileSync("psql", [DATABASE_URL, "-X", "-A", "-t", "-c", query], { encoding: "utf8" }).trim();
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

function tokenFor(id) {
  const p = Buffer.from(JSON.stringify({ sub: id, exp: Date.now() + 3600000, iat: Date.now() })).toString("base64url");
  return `${p}.${createHmac("sha256", SECRET).update(p).digest("base64url")}`;
}

async function registerClinic(prefix) {
  const res = await api("/auth/register", {
    method: "POST",
    body: {
      email: uniqueEmail(prefix),
      password: "correct horse battery staple",
      clinicName: "RBAC Test Clinic",
      ownerName: "Test Owner",
      specialty: "Cardiology",
      whatsappNumber: "+201000000000",
    },
  });
  assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.json)}`);
  const userId = res.json.user.id;
  const clinicId = sql(`select clinic_id from users where id='${userId}'`);
  sql(`update clinics set status='active' where id='${clinicId}'`);
  return { token: res.json.token, userId, clinicId };
}

function addStaff(clinicId, role) {
  const id = randomUUID();
  sql(
    `insert into users (id,email,password_hash,name,role,clinic_id,is_blocked,email_verified_at) ` +
      `values ('${id}','${uniqueEmail(role)}','x','${role} user','${role}','${clinicId}',false,now())`,
  );
  return { id, token: tokenFor(id), role };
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
    try {
      const res = await fetch(`${BASE}/api/healthz`);
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`server did not become healthy. Log:\n${serverLog}`);
    if (server.exitCode !== null) throw new Error(`server exited with ${server.exitCode}. Log:\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }

  owner = await registerClinic("owner-a"); // physician founder: role "doctor", owner-level via owner_id
  other = await registerClinic("owner-b"); // second tenant
  secretary = addStaff(owner.clinicId, "secretary");
  nurse = addStaff(owner.clinicId, "nurse");
  assistant = addStaff(owner.clinicId, "assistant");
  doctor = addStaff(owner.clinicId, "doctor"); // invited doctor, not the founder
  manager = addStaff(owner.clinicId, "manager");
  admin = addStaff(owner.clinicId, "admin");
  superadmin = addStaff(owner.clinicId, "superadmin");
});

after(() => {
  server?.kill("SIGTERM");
});

let owner, other, secretary, nurse, assistant, doctor, manager, admin, superadmin;
let patient, appointment, prescription, lab;

const A = (p = "") => `/clinics/${owner.clinicId}${p}`;

function counts() {
  const c = owner.clinicId;
  return {
    patients: Number(sql(`select count(*) from patients where clinic_id='${c}'`)),
    appointments: Number(sql(`select count(*) from appointments where clinic_id='${c}'`)),
    prescriptions: Number(sql(`select count(*) from prescriptions where clinic_id='${c}'`)),
    labs: Number(sql(`select count(*) from lab_results where clinic_id='${c}'`)),
  };
}

test("setup: one patient, appointment, prescription and lab result exist", async () => {
  const p = await api(A("/patients"), { method: "POST", token: owner.token, body: { name: "Delete Policy Patient", phone: "01000000000", age: 40 } });
  assert.equal(p.status, 201, JSON.stringify(p.json));
  patient = p.json;
  const a = await api(A("/appointments"), { method: "POST", token: owner.token, body: { patientId: patient.id, date: "2030-01-15", time: "10:00", type: "Follow-up" } });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  appointment = a.json;
  const r = await api(A("/prescriptions"), { method: "POST", token: owner.token, body: { patientId: patient.id, date: "2030-01-15", diagnosis: "x", items: [{ drug: "Test drug", dosage: "1", frequency: "daily", duration: "3 days" }] } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  prescription = r.json;
  const l = await api(A(`/patients/${patient.id}/lab-results`), { method: "POST", token: owner.token, body: { testName: "Test panel", testDate: "2030-01-15", resultValue: "ok" } });
  assert.equal(l.status, 201, JSON.stringify(l.json));
  lab = l.json;
  assert.deepEqual(counts(), { patients: 1, appointments: 1, prescriptions: 1, labs: 1 });
});

function deleteTargets() {
  return [
    ["patient", A(`/patients/${patient.id}`)],
    ["appointment", A(`/appointments/${appointment.id}`)],
    ["prescription", A(`/prescriptions/${prescription.id}`)],
    ["lab result", A(`/patients/${patient.id}/lab-results/${lab.id}`)],
  ];
}

test("every clinic role gets 403 on every permanent delete, and nothing is removed", async () => {
  const roles = [
    ["founding owner (doctor)", owner],
    ["admin", admin],
    ["doctor", doctor],
    ["secretary", secretary],
    ["nurse", nurse],
    ["assistant", assistant],
    ["manager", manager],
    ["superadmin", superadmin],
  ];
  for (const [label, who] of roles) {
    for (const [what, url] of deleteTargets()) {
      const r = await api(url, { method: "DELETE", token: who.token });
      assert.equal(r.status, 403, `${label} must get 403 deleting a ${what}, got ${r.status} ${JSON.stringify(r.json)}`);
    }
  }
  assert.deepEqual(counts(), { patients: 1, appointments: 1, prescriptions: 1, labs: 1 });
});

test("the 403 carries a clear message and code where the route is reachable", async () => {
  for (const who of [owner, superadmin]) {
    for (const [what, url] of deleteTargets()) {
      const r = await api(url, { method: "DELETE", token: who.token });
      assert.equal(r.status, 403, what);
      assert.equal(r.json?.code, "PERMANENT_DELETE_DISABLED", what);
      assert.equal(r.json?.error, "Permanent deletion is disabled", what);
    }
  }
});

test("other tenants and anonymous callers are still refused, and nothing is removed", async () => {
  for (const [what, url] of deleteTargets()) {
    assert.equal((await api(url, { method: "DELETE" })).status, 401, `anonymous ${what}`);
    assert.equal((await api(url, { method: "DELETE", token: "garbage" })).status, 401, `bad token ${what}`);
    assert.equal((await api(url, { method: "DELETE", token: other.token })).status, 403, `other tenant ${what}`);
  }
  assert.deepEqual(counts(), { patients: 1, appointments: 1, prescriptions: 1, labs: 1 });
});

test("the records are still readable after the refused deletes", async () => {
  assert.equal((await api(A(`/patients/${patient.id}`), { token: owner.token })).status, 200);
  const list = await api(A("/appointments"), { token: owner.token });
  assert.equal(list.status, 200);
  assert.ok(JSON.stringify(list.json).includes(appointment.id));
  assert.equal((await api(A(`/prescriptions/${prescription.id}`), { token: owner.token })).status, 200);
  const labs = await api(A(`/patients/${patient.id}/lab-results`), { token: owner.token });
  assert.equal(labs.status, 200);
  assert.ok(JSON.stringify(labs.json).includes(lab.id));
});

test("an appointment can still be cancelled by status instead of deleted", async () => {
  const r = await api(A(`/appointments/${appointment.id}`), { method: "PUT", token: owner.token, body: { date: "2030-01-16", time: "11:00", status: "cancelled" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(sql(`select status from appointments where id='${appointment.id}'`), "cancelled");
  assert.deepEqual(counts(), { patients: 1, appointments: 1, prescriptions: 1, labs: 1 });
});

test("deactivating a team member still works and keeps the user row", async () => {
  const member = addStaff(owner.clinicId, "assistant");
  const r = await api(A(`/team/members/${member.id}`), { method: "DELETE", token: owner.token });
  assert.equal(r.status, 204, JSON.stringify(r.json));
  assert.equal(sql(`select is_blocked from users where id='${member.id}'`), "t");
  assert.equal(sql(`select count(*) from users where id='${member.id}'`), "1");
});

test("revoking an invitation still works and keeps the invitation row", async () => {
  const id = randomUUID();
  sql(
    `insert into invitations (id,clinic_id,email,name,role,token_hash,status,invited_by,expires_at) ` +
      `values ('${id}','${owner.clinicId}','${uniqueEmail("invitee")}','Invitee','nurse','${randomBytes(16).toString("hex")}','pending','${owner.userId}', now() + interval '3 days')`,
  );
  const r = await api(A(`/team/invitations/${id}`), { method: "DELETE", token: owner.token });
  assert.equal(r.status, 204, JSON.stringify(r.json));
  assert.equal(sql(`select status from invitations where id='${id}'`), "revoked");
});
