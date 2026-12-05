/**
 * Security tests for support-session enforcement ("Login as admin").
 *
 * Locks in the rules the fix established:
 *   - a read-only support session cannot write on ANY clinic router, and the
 *     refusal does not depend on which router happens to be mounted first;
 *   - a support-session token that carries no session id, has expired, or
 *     belongs to a session that was ended is refused everywhere;
 *   - blocking the superadmin, removing the superadmin role, moving the
 *     impersonated account to another clinic, or handing the clinic to another
 *     owner ends the session on the next request;
 *   - escalation keeps the same session, does not extend it, is one-way, and
 *     every write it allows is audited with the superadmin and the session.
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
const PORT = Number(process.env.SECURITY_TEST_PORT ?? 18113);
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

/** A token signed with the app secret, for claim shapes the API would not issue. */
function mintToken(claims) {
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${p}.${createHmac("sha256", SECRET).update(p).digest("base64url")}`;
}

function tokenFor(id) {
  return mintToken({ sub: id, exp: Date.now() + 3600000, iat: Date.now() });
}

function decodePayload(token) {
  return JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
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

/** Starts a read-only support session as the clinic's owner. */
async function startSession(clinic, superadmin, reason = "customer reported a problem") {
  const started = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: superadmin.token,
    body: { reason },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.equal(started.json.impersonation.readOnly, true);
  const sessionId = started.json.sessionId ?? started.json.impersonation?.sessionId ?? null;
  return { token: started.json.token, sessionId };
}

/** Every clinic write route a support session could reach. */
function clinicWrites(clinic) {
  return [
    ["POST prices", `/clinics/${clinic.clinicId}/prices`, { visitType: "consultation", amount: 150 }],
    ["POST patients", `/clinics/${clinic.clinicId}/patients`, { name: "Support Patient", phone: "01000000042", age: 30 }],
    ["POST appointments", `/clinics/${clinic.clinicId}/appointments`, { patientId: "unknown", scheduledAt: new Date().toISOString() }],
    ["POST prescriptions", `/clinics/${clinic.clinicId}/prescriptions`, { patientId: "unknown", medications: [] }],
    ["POST finances", `/clinics/${clinic.clinicId}/finances`, { description: "support write", amount: 10 }],
    ["POST lab-results", `/clinics/${clinic.clinicId}/patients/unknown/lab-results`, { testName: "support write" }],
  ];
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

test("a read-only session cannot write on any clinic router", async () => {
  const clinic = await registerClinic("readonly-routers");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);

  for (const [name, pathname, body] of clinicWrites(clinic)) {
    const res = await api(pathname, { method: "POST", token: session.token, body });
    assert.equal(res.status, 403, `${name} must be refused in a read-only session: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.code, "impersonation_read_only", `${name} is refused by the read-only rule`);
  }

  assert.equal(sql(`SELECT count(*) FROM clinic_visit_prices WHERE clinic_id='${clinic.clinicId}'`), "0", "no price was written");
  assert.equal(sql(`SELECT count(*) FROM patients WHERE clinic_id='${clinic.clinicId}'`), "0", "no patient was written");
  assert.equal(sql(`SELECT count(*) FROM finances WHERE clinic_id='${clinic.clinicId}'`), "0", "no finance row was written");
});

test("reads still work in a read-only session", async () => {
  const clinic = await registerClinic("readonly-reads");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);

  const patients = await api(`/clinics/${clinic.clinicId}/patients`, { token: session.token });
  assert.equal(patients.status, 200, JSON.stringify(patients.json));
  const prices = await api(`/clinics/${clinic.clinicId}/prices`, { token: session.token });
  assert.equal(prices.status, 200, JSON.stringify(prices.json));
  const appointments = await api(`/clinics/${clinic.clinicId}/appointments`, { token: session.token });
  assert.equal(appointments.status, 200, JSON.stringify(appointments.json));
});

test("a support-session token with no session id is refused", async () => {
  const clinic = await registerClinic("legacy-token");
  const superadmin = addSuperadmin(clinic.clinicId);

  // The shape the API issued before session ids existed.
  const legacy = mintToken({
    sub: clinic.userId,
    iat: Date.now(),
    exp: Date.now() + 3600000,
    imp: { by: superadmin.id, ro: true },
  });

  const me = await api("/auth/me", { token: legacy });
  assert.equal(me.status, 401, JSON.stringify(me.json));
  assert.equal(me.json?.code, "support_session_legacy");

  const write = await api(`/clinics/${clinic.clinicId}/prices`, {
    method: "POST",
    token: legacy,
    body: { visitType: "consultation", amount: 150 },
  });
  assert.equal(write.status, 401, JSON.stringify(write.json));
  assert.equal(sql(`SELECT count(*) FROM clinic_visit_prices WHERE clinic_id='${clinic.clinicId}'`), "0");
});

test("an expired support session is refused", async () => {
  const clinic = await registerClinic("expired-token");
  const superadmin = addSuperadmin(clinic.clinicId);

  const expired = mintToken({
    sub: clinic.userId,
    iat: Date.now() - 7200000,
    exp: Date.now() + 3600000,
    imp: {
      by: superadmin.id,
      ro: true,
      sid: randomUUID(),
      sexp: Date.now() - 60000,
      cid: clinic.clinicId,
    },
  });

  const me = await api("/auth/me", { token: expired });
  assert.equal(me.status, 401, JSON.stringify(me.json));
  assert.equal(me.json?.code, "support_session_expired");
});

test("ending a session revokes its token immediately", async () => {
  const clinic = await registerClinic("ended-session");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);
  assert.ok(session.sessionId, "starting a session returns its id");

  const before = await api("/auth/me", { token: session.token });
  assert.equal(before.status, 200, "the session works before it ends");

  const missing = await api(`/admin/clinics/${clinic.clinicId}/impersonate/end`, {
    method: "POST",
    token: superadmin.token,
    body: {},
  });
  assert.equal(missing.status, 400, "ending a session names the session");

  const unknown = await api(`/admin/clinics/${clinic.clinicId}/impersonate/end`, {
    method: "POST",
    token: superadmin.token,
    body: { sessionId: randomUUID() },
  });
  assert.equal(unknown.status, 404, "an unknown session id ends nothing");

  const ended = await api(`/admin/clinics/${clinic.clinicId}/impersonate/end`, {
    method: "POST",
    token: superadmin.token,
    body: { sessionId: session.sessionId },
  });
  assert.equal(ended.status, 200, JSON.stringify(ended.json));

  const after = await api("/auth/me", { token: session.token });
  assert.equal(after.status, 401, JSON.stringify(after.json));
  assert.equal(after.json?.code, "support_session_revoked");

  const write = await api(`/clinics/${clinic.clinicId}/prices`, {
    method: "POST",
    token: session.token,
    body: { visitType: "consultation", amount: 150 },
  });
  assert.equal(write.status, 401, "an ended session cannot write");
});

test("blocking the superadmin revokes the session", async () => {
  const clinic = await registerClinic("blocked-superadmin");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);

  sql(`UPDATE users SET is_blocked=true WHERE id='${superadmin.id}'`);
  const me = await api("/auth/me", { token: session.token });
  assert.equal(me.status, 401, JSON.stringify(me.json));
  assert.equal(me.json?.code, "support_session_revoked");
});

test("taking the superadmin role away revokes the session", async () => {
  const clinic = await registerClinic("demoted-superadmin");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);

  sql(`UPDATE users SET role='doctor' WHERE id='${superadmin.id}'`);
  const me = await api("/auth/me", { token: session.token });
  assert.equal(me.status, 401, JSON.stringify(me.json));
  assert.equal(me.json?.code, "support_session_revoked");
});

test("handing the clinic to another owner revokes the session", async () => {
  const clinic = await registerClinic("owner-change");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);

  const newOwner = randomUUID();
  sql(
    `insert into users (id,email,password_hash,name,role,clinic_id,is_blocked,email_verified_at) ` +
      `values ('${newOwner}','${uniqueEmail("newowner")}','x','New Owner','doctor','${clinic.clinicId}',false,now())`,
  );
  sql(`UPDATE clinics SET owner_id='${newOwner}' WHERE id='${clinic.clinicId}'`);

  const me = await api("/auth/me", { token: session.token });
  assert.equal(me.status, 401, JSON.stringify(me.json));
  assert.equal(me.json?.code, "support_session_revoked");
});

test("moving the impersonated account to another clinic revokes the session", async () => {
  const clinic = await registerClinic("account-moved");
  const other = await registerClinic("account-moved-other");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);

  sql(`UPDATE users SET clinic_id='${other.clinicId}' WHERE id='${clinic.userId}'`);

  const me = await api("/auth/me", { token: session.token });
  assert.equal(me.status, 401, JSON.stringify(me.json));
  assert.equal(me.json?.code, "support_session_revoked");
});

test("escalation keeps the session, does not extend it, and is one-way", async () => {
  const clinic = await registerClinic("escalation-session");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);

  const escalated = await api("/support/escalate", {
    method: "POST",
    token: session.token,
    body: { reason: "fixing a wrong balance for ticket 4821" },
  });
  assert.equal(escalated.status, 200, JSON.stringify(escalated.json));
  assert.equal(escalated.json.sessionId, session.sessionId, "the escalation stays in the same session");

  const before = decodePayload(session.token);
  const after = decodePayload(escalated.json.token);
  assert.equal(after.imp.sid, before.imp.sid, "same session id");
  assert.equal(after.imp.sexp, before.imp.sexp, "the escalation does not extend the session");
  assert.equal(after.imp.ro, false, "the escalated token may write");

  const again = await api("/support/escalate", {
    method: "POST",
    token: escalated.json.token,
    body: { reason: "escalating twice" },
  });
  assert.equal(again.status, 409, JSON.stringify(again.json));
});

test("an escalated write is allowed and audited with the superadmin and the session", async () => {
  const clinic = await registerClinic("escalated-write");
  const superadmin = addSuperadmin(clinic.clinicId);
  const session = await startSession(clinic, superadmin);
  const escalated = await api("/support/escalate", {
    method: "POST",
    token: session.token,
    body: { reason: "customer asked for a missing patient record" },
  });
  assert.equal(escalated.status, 200, JSON.stringify(escalated.json));

  const created = await api(`/clinics/${clinic.clinicId}/patients`, {
    method: "POST",
    token: escalated.json.token,
    body: { name: "Escalated Fix", phone: "01000000044", age: 30 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));

  const row = sql(
    `SELECT admin_id || ' | ' || details FROM audit_logs ` +
      `WHERE action='IMPERSONATE_CLINIC_WRITE' AND admin_id='${superadmin.id}' ` +
      `ORDER BY created_at DESC LIMIT 1`,
  );
  assert.ok(row.startsWith(superadmin.id), `the write names the superadmin: ${row}`);
  assert.ok(row.includes(`session=${session.sessionId}`), `the write names the session: ${row}`);
  assert.ok(row.includes("/patients"), `the write names the action: ${row}`);
  assert.ok(row.includes("missing patient record"), `the write carries the escalation reason: ${row}`);
});

test("a normal login token is not affected by the support-session rules", async () => {
  const clinic = await registerClinic("normal-token");

  const write = await api(`/clinics/${clinic.clinicId}/prices`, {
    method: "POST",
    token: clinic.token,
    body: { visitType: "consultation", amount: 150 },
  });
  assert.equal(write.status, 201, JSON.stringify(write.json));
  assert.equal(
    sql(`SELECT count(*) FROM audit_logs WHERE action LIKE 'IMPERSONATE%' AND details LIKE '%${clinic.clinicId}%'`),
    "0",
    "a normal login leaves no support-session rows",
  );
});
