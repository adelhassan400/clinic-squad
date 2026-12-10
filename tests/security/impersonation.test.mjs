/**
 * Security tests for superadmin support sessions ("Login as admin").
 *
 * Locks in the approved rules:
 *   - the superadmin can start a session as the clinic's real owner, whoever
 *     that is: self-registered clinics own their clinic with role "doctor" or
 *     "manager", not the legacy literal "admin";
 *   - nobody but a superadmin can start one;
 *   - the session is read-only until the superadmin escalates it with a
 *     reason; only then does it accept writes, and the escalation plus every
 *     write that follows are audited;
 *   - starting and ending a session are both written to the audit log with the
 *     clinic, the owner, the superadmin and the reason.
 *
 * Prerequisites: api-server build, PostgreSQL with the schema pushed, and
 * DATABASE_URL pointing at a throwaway database.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.SECURITY_TEST_PORT ?? 18112);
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
  try { json = JSON.parse(text); } catch { /* leave null */ }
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
  const email = uniqueEmail(prefix);
  const res = await api("/auth/register", {
    method: "POST",
    body: {
      email,
      password: "correct horse battery staple",
      clinicName: "Support Session Clinic",
      ownerName: "Test Owner",
      specialty: "Cardiology",
      whatsappNumber: "+201000000000",
    },
  });
  assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.json)}`);
  const userId = res.json.user.id;
  const clinicId = sql(`SELECT clinic_id FROM users WHERE id='${userId}'`);
  sql(`UPDATE clinics SET status='active' WHERE id='${clinicId}'`);
  sql(`UPDATE users SET email_verified_at=now() WHERE id='${userId}'`);
  return { email, userId, clinicId, token: res.json.token, role: res.json.user.role };
}

function addSuperadmin(clinicId) {
  const id = randomUUID();
  sql(
    `insert into users (id,email,password_hash,name,role,clinic_id,is_blocked,email_verified_at) ` +
      `values ('${id}','${uniqueEmail("superadmin")}','x','Super Admin','superadmin','${clinicId}',false,now())`,
  );
  return { id, token: tokenFor(id) };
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
      if (res.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server did not become healthy. Log:\n${serverLog}`);
    if (server.exitCode !== null) throw new Error(`server exited with ${server.exitCode}. Log:\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
});

after(() => {
  server?.kill();
});

test("a self-registered owner can be impersonated, and the session is read-only", async () => {
  const clinic = await registerClinic("impersonate-owner");
  const superadmin = addSuperadmin(clinic.clinicId);
  assert.notEqual(clinic.role, "admin", "self-registered owners are doctors or managers, not the legacy admin role");

  const started = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: superadmin.token,
    body: { reason: "customer reported a missing patient" },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.equal(started.json.impersonation.active, true);
  assert.equal(started.json.impersonation.readOnly, true);
  assert.equal(started.json.user.id, clinic.userId);
  assert.ok(started.json.token, "a session token is issued");

  // The session is the owner's own identity.
  const me = await api("/auth/me", { token: started.json.token });
  assert.equal(me.status, 200, JSON.stringify(me.json));
  assert.equal(me.json.id, clinic.userId);

  // Reads work.
  const patients = await api(`/clinics/${clinic.clinicId}/patients`, { token: started.json.token });
  assert.equal(patients.status, 200, JSON.stringify(patients.json));

  // Writes are refused, and refused clearly.
  const write = await api(`/clinics/${clinic.clinicId}/patients`, {
    method: "POST",
    token: started.json.token,
    body: { name: "Support Session Patient", phone: "01000000042", age: 30 },
  });
  assert.equal(write.status, 403, JSON.stringify(write.json));
  assert.equal(write.json?.code, "impersonation_read_only");
  assert.equal(
    sql(`SELECT count(*) FROM patients WHERE clinic_id='${clinic.clinicId}'`),
    "0",
    "a read-only session records nothing",
  );
});

test("only a superadmin may start a support session", async () => {
  const clinic = await registerClinic("impersonate-rbac");
  const denied = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: clinic.token,
  });
  assert.equal(denied.status, 403, "a clinic owner cannot impersonate");
  const anonymous = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, { method: "POST" });
  assert.equal(anonymous.status, 401);
});

test("start and end are both written to the audit log", async () => {
  const clinic = await registerClinic("impersonate-audit");
  const superadmin = addSuperadmin(clinic.clinicId);

  const started = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: superadmin.token,
    body: { reason: "phone support" },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));

  const startRow = sql(
    `SELECT details FROM audit_logs WHERE admin_id='${superadmin.id}' AND action='IMPERSONATE_CLINIC_ADMIN' ORDER BY created_at DESC LIMIT 1`,
  );
  assert.ok(startRow.includes(clinic.clinicId), `start row names the clinic: ${startRow}`);
  assert.ok(startRow.includes(clinic.email), `start row names the owner: ${startRow}`);
  assert.ok(startRow.includes("phone support"), `start row keeps the reason: ${startRow}`);
  assert.ok(startRow.includes("read-only"), "start row says the session is read-only");
  assert.ok(
    startRow.includes(`session=${started.json.sessionId}`),
    `start row names the session, so an end can revoke it: ${startRow}`,
  );

  const ended = await api(`/admin/clinics/${clinic.clinicId}/impersonate/end`, {
    method: "POST",
    token: superadmin.token,
    body: { sessionId: started.json.sessionId },
  });
  assert.equal(ended.status, 200, JSON.stringify(ended.json));
  const endRow = sql(
    `SELECT details FROM audit_logs WHERE admin_id='${superadmin.id}' AND action='IMPERSONATE_CLINIC_END' ORDER BY created_at DESC LIMIT 1`,
  );
  assert.ok(endRow.includes(clinic.clinicId), `end row names the clinic: ${endRow}`);
  assert.ok(endRow.includes(clinic.email), `end row names the owner: ${endRow}`);
});

test("a blocked clinic or owner cannot be impersonated", async () => {  const clinic = await registerClinic("impersonate-blocked");
  const superadmin = addSuperadmin(clinic.clinicId);

  sql(`UPDATE clinics SET status='blocked' WHERE id='${clinic.clinicId}'`);
  const blockedClinic = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: superadmin.token,
  });
  assert.equal(blockedClinic.status, 409, JSON.stringify(blockedClinic.json));
  sql(`UPDATE clinics SET status='active' WHERE id='${clinic.clinicId}'`);

  sql(`UPDATE users SET is_blocked=true WHERE id='${clinic.userId}'`);
  const blockedOwner = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: superadmin.token,
  });
  assert.equal(blockedOwner.status, 409, JSON.stringify(blockedOwner.json));
  sql(`UPDATE users SET is_blocked=false WHERE id='${clinic.userId}'`);
});

test("escalation needs a reason, and then writes work and are audited", async () => {
  const clinic = await registerClinic("impersonate-escalate");
  const superadmin = addSuperadmin(clinic.clinicId);

  const started = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: superadmin.token,
    body: { reason: "customer reports a wrong balance" },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const readOnlyToken = started.json.token;

  const noReason = await api("/support/escalate", { method: "POST", token: readOnlyToken, body: {} });
  assert.equal(noReason.status, 400, JSON.stringify(noReason.json));
  const shortReason = await api("/support/escalate", {
    method: "POST",
    token: readOnlyToken,
    body: { reason: "fix" },
  });
  assert.equal(shortReason.status, 400, JSON.stringify(shortReason.json));
  const stillBlocked = await api(`/clinics/${clinic.clinicId}/patients`, {
    method: "POST",
    token: readOnlyToken,
    body: { name: "Should Not Exist", phone: "01000000043", age: 30 },
  });
  assert.equal(stillBlocked.status, 403, "an un-escalated session still refuses writes");
  assert.equal(stillBlocked.json?.code, "impersonation_read_only");

  const escalated = await api("/support/escalate", {
    method: "POST",
    token: readOnlyToken,
    body: { reason: "fixing a wrong balance for ticket 4821" },
  });
  assert.equal(escalated.status, 200, JSON.stringify(escalated.json));
  assert.equal(escalated.json.impersonation.readOnly, false);
  assert.ok(escalated.json.token, "an escalated token is issued");

  const escalateRow = sql(
    `SELECT details FROM audit_logs WHERE admin_id='${superadmin.id}' AND action='IMPERSONATE_CLINIC_ESCALATE' ORDER BY created_at DESC LIMIT 1`,
  );
  assert.ok(escalateRow.includes(clinic.clinicId), `escalation row names the clinic: ${escalateRow}`);
  assert.ok(escalateRow.includes(clinic.email), `escalation row names the owner: ${escalateRow}`);
  assert.ok(escalateRow.includes("ticket 4821"), `escalation row keeps the reason: ${escalateRow}`);

  const created = await api(`/clinics/${clinic.clinicId}/patients`, {
    method: "POST",
    token: escalated.json.token,
    body: { name: "Escalated Fix", phone: "01000000044", age: 30 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(
    sql(`SELECT count(*) FROM patients WHERE clinic_id='${clinic.clinicId}'`),
    "1",
    "the escalated session actually writes",
  );
  const writeRow = sql(
    `SELECT details FROM audit_logs WHERE admin_id='${superadmin.id}' AND action='IMPERSONATE_CLINIC_WRITE' ORDER BY created_at DESC LIMIT 1`,
  );
  assert.ok(writeRow.includes("/patients"), `write row names the action: ${writeRow}`);
  assert.ok(writeRow.includes("ticket 4821"), `write row carries the escalation reason: ${writeRow}`);

  const read = await api(`/clinics/${clinic.clinicId}/patients`, { token: escalated.json.token });
  assert.equal(read.status, 200);

  const notSupport = await api("/support/escalate", {
    method: "POST",
    token: clinic.token,
    body: { reason: "trying to escalate a normal login" },
  });
  assert.equal(notSupport.status, 403, JSON.stringify(notSupport.json));
});
