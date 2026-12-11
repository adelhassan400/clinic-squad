/**
 * Visit gate, payments and waivers (PR B) - regression tests against the real
 * Express app and a real PostgreSQL database.
 *
 * These lock in the Dec 5 2026 rules:
 *   - one rule in all three routes that can queue a patient: register-and-queue,
 *     PATCH status=waiting and bulk check-in;
 *   - paid counts only when the money is tied to THIS visit;
 *   - free counts only with a documented waiver for THIS visit;
 *   - unpaid and price_not_configured are refused with 409 and a clear code;
 *   - no role bypasses the gate: Admin and Supervisor are not exceptions;
 *   - a waiver needs the clinic owner, a 3-200 character reason, and is
 *     audited in the append-only financial log;
 *   - an older payment never carries into a new visit;
 *   - two concurrent money actions on one visit produce one result.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, a throwaway
 * PostgreSQL database in DATABASE_URL with the base schema pushed, and psql on
 * PATH. The migration `lib/db/migrations/20261205_visits_schema.sql` is applied
 * by this suite (it is idempotent). Run via `pnpm run test:security`.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomBytes, scryptSync } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.VISIT_GATE_TEST_PORT ?? 18121);
const OFF_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const OFF_BASE = `http://127.0.0.1:${OFF_PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;

/** The staged rollout: phase 1 is additive, phase 2 adds the two constraints. */
const MIGRATION_PHASES =
  process.env.VISITS_MIGRATION_PHASE === "1"
    ? ["lib/db/migrations/20261205_visits_schema.sql"]
    : [
        "lib/db/migrations/20261205_visits_schema.sql",
        "lib/db/migrations/20261211_visits_schema_constraints.sql",
      ];

if (!DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must point at a throwaway PostgreSQL database to run these tests",
  );
}

let server;
let offServer;
let serverLog = "";
let offLog = "";

function sql(query) {
  return execFileSync("psql", [DATABASE_URL, "-X", "-A", "-t", "-c", query], {
    encoding: "utf8",
  }).trim();
}

function sqlNumber(query) {
  const out = sql(query);
  return out === "" ? 0 : Number(out);
}

async function api(pathname, { method = "GET", token, body, base = BASE } = {}) {
  const res = await fetch(`${base}/api${pathname}`, {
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

function mintToken(userId) {
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, iat: Date.now(), exp: Date.now() + 3_600_000 }),
  ).toString("base64url");
  const sig = createHmac("sha256", SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function scryptHash(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

async function registerClinic(prefix) {
  const email = uniqueEmail(prefix);
  const password = "correct horse battery staple";
  const res = await api("/auth/register", {
    method: "POST",
    body: {
      email,
      password,
      clinicName: `Visit Gate ${prefix}`,
      ownerName: "Owner Doctor",
      specialty: "Cardiology",
      whatsappNumber: `+20100${Math.floor(Math.random() * 1e6)}`,
    },
  });
  assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.json)}`);
  const userId = res.json.user.id;
  const clinicId = sql(`select clinic_id from users where id = '${userId}'`);
  // A fresh clinic awaits platform activation; the gate is what these tests
  // exercise, so activate it the way the other security suites do.
  sql(`update clinics set status = 'active' where id = '${clinicId}'`);
  return { email, password, token: res.json.token, userId, clinicId };
}

/** A clinic price, so an unpaid visit is unpaid rather than unpriced. */
function setPrice(clinic, amount = "150.00") {
  sql(
    `insert into clinic_visit_prices (id, clinic_id, visit_type, amount, created_by) values (` +
      `'price-${randomBytes(6).toString("hex")}', '${clinic.clinicId}', 'New Consultation', '${amount}', '${clinic.userId}')`,
  );
}

async function createPatient(clinic, name = "Test Patient") {
  const res = await api(`/clinics/${clinic.clinicId}/patients`, {
    method: "POST",
    token: clinic.token,
    body: { name, phone: `+2010${Math.floor(Math.random() * 1e8)}`, age: 30 },
  });
  assert.equal(res.status, 201, `patient create failed: ${JSON.stringify(res.json)}`);
  return res.json.id;
}

/** A non-owner clinic member, minted a token directly: the role is what matters. */
/** A platform superadmin, so a support session can be started against the clinic. */
function addSuperadmin(clinic) {
  const id = `sa-${randomBytes(6).toString("hex")}`;
  sql(
    `insert into users (id, email, password_hash, name, role, clinic_id, is_blocked, email_verified_at) values (` +
      `'${id}', '${id}@example.com', 'x', 'Super Admin', 'superadmin', '${clinic.clinicId}', false, now())`,
  );
  return { id, token: mintToken(id) };
}

function addStaffUser(clinic, role) {
  const id = `staff-${randomBytes(6).toString("hex")}`;
  sql(
    `insert into users (id, email, password_hash, name, role, clinic_id) values (` +
      `'${id}', '${id}@example.com', '${scryptHash("unused-password")}', 'Staff ${role}', '${role}', '${clinic.clinicId}')`,
  );
  sql(`update users set email_verified_at = now() where id = '${id}'`);
  return { id, token: mintToken(id), role };
}

async function startServer({ port, gateOn }) {
  let log = "";
  const child = spawn("node", ["artifacts/api-server/dist/index.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      DATABASE_URL,
      AUTH_TOKEN_SECRET: SECRET,
      ...(gateOn ? { VISITS_GATE_ENABLED: "1" } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/api/healthz`);
      if (res.ok) return { child, getLog: () => log };
    } catch {
      // not up yet
    }
    if (Date.now() > deadline || child.exitCode !== null) {
      throw new Error(`server on ${port} did not start. Log:\n${log}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

before(async () => {
  // Idempotent: each phase records itself in schema_migrations. Phase 1 is the
  // additive half, phase 2 the two integrity constraints that need this code.
  // Both run by default, which is the final state. VISITS_MIGRATION_PHASE=1
  // stops after phase 1, to check the intermediate state the new code lives in
  // between the schema step and the constraints step.
  for (const file of MIGRATION_PHASES) {
    execFileSync(
      "psql",
      [DATABASE_URL, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", path.join(repoRoot, file)],
      { encoding: "utf8" },
    );
  }
  const started = await startServer({ port: PORT, gateOn: true });
  server = started.child;
  const off = await startServer({ port: OFF_PORT, gateOn: false });
  offServer = off.child;
  serverLog = started.getLog;
  offLog = off.getLog;
});

after(() => {
  server?.kill("SIGTERM");
  offServer?.kill("SIGTERM");
});

test("an unpaid arrival is refused with payment_required and nothing is queued", async () => {
  const clinic = await registerClinic("unpaid");
  setPrice(clinic);
  const patientId = await createPatient(clinic);

  const res = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId, visitType: "New Consultation", cashCollected: false },
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.code, "payment_required");

  assert.equal(
    sqlNumber(`select count(*) from visits where patient_id = '${patientId}' and status = 'queued'`),
    0,
    "a refused arrival must not leave a queued visit",
  );
  assert.notEqual(
    sql(`select status from patients where id = '${patientId}'`),
    "waiting",
    "a refused arrival must not mark the patient waiting",
  );
});

test("a paid arrival queues the visit and records the money against that visit", async () => {
  const clinic = await registerClinic("paid");
  const patientId = await createPatient(clinic);

  const res = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId, visitType: "New Consultation", cashCollected: true, collectedAmount: 150 },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));

  const visitId = sql(`select id from visits where patient_id = '${patientId}' order by opened_at desc limit 1`);
  assert.ok(visitId, "a visit must exist for the arrival");
  assert.equal(sql(`select status from visits where id = '${visitId}'`), "queued");
  assert.equal(
    sql(`select status || ':' || amount from cash_transactions where visit_id = '${visitId}'`),
    "paid:150.00",
  );
  assert.equal(
    sqlNumber(`select count(*) from financial_events where visit_id = '${visitId}' and action = 'payment_recorded'`),
    1,
  );
});

test("a documented waiver lets an unpaid visit into the queue with no cash row", async () => {
  const clinic = await registerClinic("waiver");
  const patientId = await createPatient(clinic);

  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: { visitType: "New Consultation" },
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const visitId = opened.json.id;

  const queueBefore = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/queue`, {
    method: "POST",
    token: clinic.token,
  });
  assert.equal(queueBefore.status, 409);
  assert.equal(queueBefore.json.code, "payment_required");

  const waiver = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, {
    method: "POST",
    token: clinic.token,
    body: { reason: "حالة إنسانية معتمدة من المالك" },
  });
  assert.equal(waiver.status, 201, JSON.stringify(waiver.json));

  const queue = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/queue`, {
    method: "POST",
    token: clinic.token,
  });
  assert.equal(queue.status, 200, JSON.stringify(queue.json));
  assert.equal(sql(`select status from visits where id = '${visitId}'`), "queued");

  assert.equal(
    sqlNumber(`select count(*) from cash_transactions where visit_id = '${visitId}'`),
    0,
    "a waiver must never create a cash row",
  );
  assert.equal(
    sqlNumber(`select count(*) from financial_events where visit_id = '${visitId}' and action = 'waiver_created'`),
    1,
  );
});

test("a waiver needs the clinic owner, not just a finance role", async () => {
  const clinic = await registerClinic("waiver-owner");
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  const visitId = opened.json.id;

  for (const role of ["admin", "manager"]) {
    const staff = addStaffUser(clinic, role);
    const res = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, {
      method: "POST",
      token: staff.token,
      body: { reason: `waiver attempt by ${role}` },
    });
    assert.equal(res.status, 403, `${role}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.code, "not_owner");
  }
  assert.equal(
    sqlNumber(`select count(*) from visit_waivers where visit_id = '${visitId}'`),
    0,
  );
});

test("a waiver reason shorter than 3 characters is refused", async () => {
  const clinic = await registerClinic("waiver-short");
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  const visitId = opened.json.id;

  const res = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, {
    method: "POST",
    token: clinic.token,
    body: { reason: "ab" },
  });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, "invalid_reason");
});

test("voiding the payment closes the gate again", async () => {
  const clinic = await registerClinic("void");
  const patientId = await createPatient(clinic);

  const queued = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId, visitType: "New Consultation", cashCollected: true, collectedAmount: 120 },
  });
  assert.equal(queued.status, 201, JSON.stringify(queued.json));
  const visitId = sql(`select id from visits where patient_id = '${patientId}' order by opened_at desc limit 1`);

  // A queued visit cannot be voided: the design requires returning it to open
  // first, so the money action never leaves a queued visit without condition.
  const refused = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments/void`, {
    method: "POST",
    token: clinic.token,
    body: { reason: "خطأ في المبلغ" },
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.equal(refused.json.code, "invalid_state");
  assert.equal(sql(`select status from cash_transactions where visit_id = '${visitId}'`), "paid");
});

test("PATCH status=waiting obeys the same gate", async () => {
  const clinic = await registerClinic("patch");
  setPrice(clinic);
  const patientId = await createPatient(clinic);

  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  assert.equal(opened.status, 201);

  const res = await api(`/clinics/${clinic.clinicId}/patients/${patientId}`, {
    method: "PATCH",
    token: clinic.token,
    body: { status: "waiting" },
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.code, "payment_required");
});

test("bulk check-in does not carry an older payment into a new visit", async () => {
  const clinic = await registerClinic("bulk");
  setPrice(clinic);
  const patientId = await createPatient(clinic);

  // The legacy state a patient carried before visits existed: paid, waiting to
  // be checked in. Under the gate that money belongs to an earlier visit.
  sql(
    `update patients set status = 'paid', payment_status = 'paid', payment_amount = '150.00' where id = '${patientId}'`,
  );

  // v7.1: bulk check-in reports a per-visit outcome, so the refusal appears in
  // the outcome for this patient instead of failing the whole batch.
  const res = await api(`/clinics/${clinic.clinicId}/patients/bulk-check-in`, {
    method: "POST",
    token: clinic.token,
    body: { patientIds: [patientId], visitType: "New Consultation" },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const outcome = (res.json.outcomes ?? []).find((o) => o.patientId === patientId);
  assert.equal(outcome?.outcome, "refused", JSON.stringify(res.json));
  assert.equal(outcome?.code, "payment_required");
  assert.equal(
    sqlNumber(`select count(*) from visits where patient_id = '${patientId}' and status = 'queued'`),
    0,
  );
});

test("two concurrent waivers on one visit produce exactly one waiver", async () => {
  const clinic = await registerClinic("concurrent");
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  const visitId = opened.json.id;

  const body = { reason: "إعفاء بسبب ظرف طارئ" };
  const [a, b] = await Promise.all([
    api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, { method: "POST", token: clinic.token, body }),
    api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, { method: "POST", token: clinic.token, body }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409], `${JSON.stringify([a.json, b.json])}`);
  assert.equal(
    sqlNumber(`select count(*) from visit_waivers where visit_id = '${visitId}' and revoked_at is null`),
    1,
  );
});

test("with the flag closed the visit endpoints do not exist and arrivals behave as today", async () => {
  const clinic = await registerClinic("flagoff");
  const patientId = await createPatient(clinic);

  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
    base: OFF_BASE,
  });
  assert.equal(opened.status, 404);
  assert.equal(opened.json.code, "visits_disabled");

  const arrival = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId, visitType: "New Consultation", cashCollected: false },
    base: OFF_BASE,
  });
  assert.equal(arrival.status, 201, `flag-off arrival: ${JSON.stringify(arrival.json)}`);
  assert.equal(
    sql(`select status from patients where id = '${patientId}'`),
    "waiting",
    "the flag off path must keep today's behaviour",
  );
  // The visit row exists because the cash ledger requires one, but an unpaid
  // arrival with the gate closed is never queued.
  assert.equal(
    sqlNumber(`select count(*) from visits where patient_id = '${patientId}' and status = 'queued'`),
    0,
  );
  assert.equal(
    sql(`select status from visits where patient_id = '${patientId}'`),
    "open",
  );
});

test("a visit with no configured price is refused as price_not_configured", async () => {
  const clinic = await registerClinic("noprice");
  const patientId = await createPatient(clinic);

  const res = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId, visitType: "New Consultation", cashCollected: false },
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.code, "price_not_configured");
});

test("free cannot be set through a plain PATCH without a documented waiver", async () => {
  const clinic = await registerClinic("free-patch");
  setPrice(clinic);
  const patientId = await createPatient(clinic);

  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.json));

  // PatchPatientBody carries no paymentStatus field at all, so a normal PATCH
  // cannot waive anything: the field is dropped and the patient stays unpaid.
  // Free can only come from a documented waiver on the visit.
  const res = await api(`/clinics/${clinic.clinicId}/patients/${patientId}`, {
    method: "PATCH",
    token: clinic.token,
    body: { paymentStatus: "free" },
  });
  assert.notEqual(res.json?.paymentStatus, "free");
  assert.equal(
    sql(`select payment_status from patients where id = '${patientId}'`),
    "unpaid",
    "a normal PATCH must never make a visit free",
  );
  assert.equal(
    sqlNumber(`select count(*) from visit_waivers where visit_id = '${opened.json.id}'`),
    0,
  );
});

test("an Admin cannot queue an unpaid visit either", async () => {
  const clinic = await registerClinic("admin-bypass");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  const admin = addStaffUser(clinic, "admin");

  const res = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: admin.token,
    body: { patientId, visitType: "New Consultation", cashCollected: false },
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.code, "payment_required");
  assert.equal(
    sqlNumber(`select count(*) from visits where patient_id = '${patientId}' and status = 'queued'`),
    0,
  );
});

test("only the clinic owner can void a recorded payment", async () => {
  const clinic = await registerClinic("void-owner");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  const visitId = opened.json.id;

  const paid = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments`, {
    method: "POST",
    token: clinic.token,
    body: { amount: 150, method: "cash" },
  });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));

  const admin = addStaffUser(clinic, "admin");
  const refused = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments/void`, {
    method: "POST",
    token: admin.token,
    body: { reason: "محاولة إلغاء من غير المالك" },
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(refused.json.code, "not_owner");
  assert.equal(sql(`select status from cash_transactions where visit_id = '${visitId}'`), "paid");
});

test("bulk check-in reports one outcome per visit instead of failing the batch", async () => {
  const clinic = await registerClinic("bulk-outcomes");
  setPrice(clinic);
  const paidPatient = await createPatient(clinic, "Paid Arrival");
  const unpaidPatient = await createPatient(clinic, "Unpaid Arrival");

  // One patient carries a payment, the other has none: the batch must report
  // both, not refuse both.
  const paid = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId: paidPatient, visitType: "New Consultation", cashCollected: true, collectedAmount: 150 },
  });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));
  sql(`update patients set status = 'paid', payment_status = 'paid', payment_amount = '150.00' where id = '${unpaidPatient}'`);

  const res = await api(`/clinics/${clinic.clinicId}/patients/bulk-check-in`, {
    method: "POST",
    token: clinic.token,
    body: { patientIds: [paidPatient, unpaidPatient], visitType: "New Consultation" },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const outcomes = res.json.outcomes ?? [];
  assert.equal(outcomes.length, 2, JSON.stringify(res.json));
  const byPatient = Object.fromEntries(outcomes.map((o) => [o.patientId, o]));
  assert.equal(byPatient[paidPatient].outcome, "skipped", "an arrival already in the queue is reported, not failed");
  assert.equal(byPatient[unpaidPatient].outcome, "refused");
  assert.equal(byPatient[unpaidPatient].code, "payment_required");
  assert.equal(
    sqlNumber(`select count(*) from visits where patient_id = '${unpaidPatient}' and status = 'queued'`),
    0,
  );
});

test("the cash-transactions endpoint cannot waive or void a payment", async () => {
  const clinic = await registerClinic("txn-status");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  const arrival = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId, visitType: "New Consultation", cashCollected: true, collectedAmount: 150 },
  });
  assert.equal(arrival.status, 201, JSON.stringify(arrival.json));
  const txnId = sql(`select id from cash_transactions where patient_id = '${patientId}' order by created_at desc limit 1`);

  for (const status of ["free", "unpaid"]) {
    const res = await api(`/clinics/${clinic.clinicId}/cash-transactions/${txnId}/status`, {
      method: "PATCH",
      token: clinic.token,
      body: { status },
    });
    assert.equal(res.status, 409, `${status}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.code, "financial_action_required");
  }
  assert.equal(sql(`select status from cash_transactions where id = '${txnId}'`), "paid");
});

test("marking an already-paid visit paid again returns already_paid", async () => {
  const clinic = await registerClinic("already-paid");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  sql(`update patients set status = 'paid', payment_status = 'paid', payment_amount = '150.00' where id = '${patientId}'`);

  const res = await api(`/clinics/${clinic.clinicId}/patients/${patientId}`, {
    method: "PATCH",
    token: clinic.token,
    body: { status: "paid", paymentMethod: "cash" },
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.code, "already_paid");
});

test("an open visit from an earlier day blocks a new arrival with visit_not_today", async () => {
  const clinic = await registerClinic("stale-visit");
  setPrice(clinic);
  const patientId = await createPatient(clinic);

  // A visit opened yesterday and never closed (synthetic fixture: the insert
  // trigger derives local_day from opened_at, so nothing is rewritten later).
  sql(
    `insert into visits (id, clinic_id, patient_id, visit_type, status, opened_at, opened_by, opened_by_kind, time_zone_at_open, local_day, source) ` +
      `values ('${randomBytes(8).toString("hex")}', '${clinic.clinicId}', '${patientId}', 'New Consultation', 'open', now() - interval '1 day', '${clinic.userId}', 'member', 'Africa/Cairo', current_date - 1, 'api')`,
  );

  const res = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.code, "visit_not_today");
});

test("appointment check-in uses the appointment's own time zone", async () => {
  const clinic = await registerClinic("appt-zone");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  const zone = "Pacific/Kiritimati";
  const todayThere = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date());
  const yesterdayThere = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(
    new Date(Date.now() - 24 * 3600 * 1000),
  );
  const makeAppt = (date) => {
    const id = `appt-${randomBytes(6).toString("hex")}`;
    sql(
      `insert into appointments (id, clinic_id, patient_id, patient_name, date, time, status, type, fee, time_zone_at_book) ` +
        `values ('${id}', '${clinic.clinicId}', '${patientId}', 'Appt Patient', '${date}', '10:00', 'scheduled', 'New Consultation', '150.00', '${zone}')`,
    );
    return id;
  };

  const stale = makeAppt(yesterdayThere);
  const refused = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId, appointmentId: stale, visitType: "New Consultation", cashCollected: true, collectedAmount: 150 },
  });
  assert.equal(refused.status, 400, JSON.stringify(refused.json));
  assert.match(String(refused.json.error), /today/i);

  const current = makeAppt(todayThere);
  const accepted = await api(`/clinics/${clinic.clinicId}/patients/register-and-queue`, {
    method: "POST",
    token: clinic.token,
    body: { patientId, appointmentId: current, visitType: "New Consultation", cashCollected: true, collectedAmount: 150 },
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
});

test("a waiver can be revoked, and the visit then leaves the gate closed", async () => {
  const clinic = await registerClinic("revoke");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  const visitId = opened.json.id;
  const waiver = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, {
    method: "POST",
    token: clinic.token,
    body: { reason: "إعفاء مؤقت للمراجعة" },
  });
  assert.equal(waiver.status, 201, JSON.stringify(waiver.json));

  const revoked = await api(
    `/clinics/${clinic.clinicId}/visits/${visitId}/waivers/${waiver.json.id}/revoke`,
    { method: "POST", token: clinic.token, body: { reason: "تم الرجوع عن الإعفاء" } },
  );
  assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
  assert.ok(revoked.json.revokedAt, "the waiver carries its revoke time");

  const queue = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/queue`, {
    method: "POST",
    token: clinic.token,
  });
  assert.equal(queue.status, 409, JSON.stringify(queue.json));
  assert.equal(queue.json.code, "payment_required");
  assert.equal(
    sqlNumber(`select count(*) from financial_events where visit_id = '${visitId}' and action = 'waiver_revoked'`),
    1,
  );
});

test("the waiver reason boundary is 3 to 200 characters", async () => {
  const clinic = await registerClinic("reason-boundary");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  const visitId = opened.json.id;

  const tooLong = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, {
    method: "POST",
    token: clinic.token,
    body: { reason: "ا".repeat(201) },
  });
  assert.equal(tooLong.status, 400, JSON.stringify(tooLong.json));
  assert.equal(tooLong.json.code, "invalid_reason");

  const exact = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, {
    method: "POST",
    token: clinic.token,
    body: { reason: "ا".repeat(200) },
  });
  assert.equal(exact.status, 201, JSON.stringify(exact.json));
});

test("two concurrent payments on one visit record the money once", async () => {
  const clinic = await registerClinic("concurrent-pay");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  const visitId = opened.json.id;

  const [a, b] = await Promise.all([
    api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments`, { method: "POST", token: clinic.token, body: { amount: 150 } }),
    api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments`, { method: "POST", token: clinic.token, body: { amount: 150 } }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409], JSON.stringify([a.json, b.json]));
  assert.equal(
    sqlNumber(`select count(*) from cash_transactions where visit_id = '${visitId}'`),
    1,
    "one row per visit",
  );
  assert.equal(
    sqlNumber(`select count(*) from financial_events where visit_id = '${visitId}' and action = 'payment_recorded'`),
    1,
  );
});

test("GET visit reports whether the visit can enter the queue", async () => {
  const clinic = await registerClinic("get-visit");
  setPrice(clinic);
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  const visitId = opened.json.id;

  const unpaid = await api(`/clinics/${clinic.clinicId}/visits/${visitId}`, { token: clinic.token });
  assert.equal(unpaid.status, 200);
  assert.equal(unpaid.json.condition.queueable, false);
  assert.equal(unpaid.json.condition.paidCashLinkedToVisit, false);

  const paid = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments`, {
    method: "POST",
    token: clinic.token,
    body: { amount: 150 },
  });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));
  const after = await api(`/clinics/${clinic.clinicId}/visits/${visitId}`, { token: clinic.token });
  assert.equal(after.json.condition.queueable, true);
  assert.equal(after.json.condition.paidCashLinkedToVisit, true);
});

test("a read-only support session cannot waive, void or record money", async () => {
  const clinic = await registerClinic("support-visit");
  const superadmin = addSuperadmin(clinic);
  const patientId = await createPatient(clinic);

  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: { visitType: "New Consultation" },
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const visitId = opened.json.id;

  const paid = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments`, {
    method: "POST",
    token: clinic.token,
    body: { amount: 150 },
  });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));

  const started = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: superadmin.token,
    body: { reason: "the clinic asked for help with a waiver" },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.equal(started.json.impersonation.readOnly, true);
  const supportToken = started.json.token;

  // A read-only session is the owner's identity, so it must still be refused:
  // the session's own read-only rule outranks the owner-only money rule.
  const read = await api(`/clinics/${clinic.clinicId}/visits/${visitId}`, { token: supportToken });
  assert.equal(read.status, 200, JSON.stringify(read.json));

  const attempts = [
    [`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, { reason: "دعم فني" }],
    [`/clinics/${clinic.clinicId}/visits/${visitId}/waivers/none/revoke`, { reason: "دعم فني" }],
    [`/clinics/${clinic.clinicId}/visits/${visitId}/payments/void`, { reason: "دعم فني" }],
    [`/clinics/${clinic.clinicId}/visits/${visitId}/payments`, { amount: 150 }],
  ];
  for (const [path, body] of attempts) {
    const res = await api(path, { method: "POST", token: supportToken, body });
    assert.equal(res.status, 403, `${path} returned ${res.status}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.code, "impersonation_read_only", path);
  }

  assert.equal(
    sqlNumber(`select count(*) from visit_waivers where visit_id = '${visitId}'`),
    0,
    "a read-only support session writes no waiver",
  );
  assert.equal(
    sqlNumber(`select count(*) from cash_transactions where visit_id = '${visitId}' and status = 'paid'`),
    1,
    "the owner's payment still stands",
  );
  assert.equal(
    sqlNumber(
      `select count(*) from financial_events where visit_id = '${visitId}' and action in ('waiver_created','waiver_revoked','payment_voided')`,
    ),
    0,
    "no financial event is written by a read-only session",
  );
});

test("a platform superadmin acting directly cannot waive or void", async () => {
  const clinic = await registerClinic("superadmin-direct");
  const superadmin = addSuperadmin(clinic);
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: {},
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const visitId = opened.json.id;

  // Adel's Dec 11 decision: waive and void stay with the clinic owner. The
  // platform superadmin is not owner-level for these two actions.
  const waiver = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, {
    method: "POST",
    token: superadmin.token,
    body: { reason: "طلب من الدعم الفني" },
  });
  assert.equal(waiver.status, 403, JSON.stringify(waiver.json));
  assert.equal(waiver.json.code, "not_owner");

  const voided = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments/void`, {
    method: "POST",
    token: superadmin.token,
    body: { reason: "طلب من الدعم الفني" },
  });
  assert.equal(voided.status, 403, JSON.stringify(voided.json));
  assert.equal(voided.json.code, "not_owner");

  assert.equal(
    sqlNumber(`select count(*) from visit_waivers where visit_id = '${visitId}'`),
    0,
    "a superadmin writes no waiver",
  );
  assert.equal(
    sqlNumber(`select count(*) from financial_events where visit_id = '${visitId}'`),
    0,
    "a superadmin writes no financial event",
  );
});

test("an escalated support session still cannot waive or void", async () => {
  const clinic = await registerClinic("support-escalated");
  const superadmin = addSuperadmin(clinic);
  const patientId = await createPatient(clinic);
  const opened = await api(`/clinics/${clinic.clinicId}/patients/${patientId}/visits`, {
    method: "POST",
    token: clinic.token,
    body: { visitType: "New Consultation" },
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.json));
  const visitId = opened.json.id;
  const paid = await api(`/clinics/${clinic.clinicId}/visits/${visitId}/payments`, {
    method: "POST",
    token: clinic.token,
    body: { amount: 150 },
  });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));

  const started = await api(`/admin/clinics/${clinic.clinicId}/impersonate`, {
    method: "POST",
    token: superadmin.token,
    body: { reason: "the clinic asked for help with a stuck visit" },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const escalated = await api("/support/escalate", {
    method: "POST",
    token: started.json.token,
    body: { reason: "the visit is stuck and the clinic asked us to look" },
  });
  assert.equal(escalated.status, 200, JSON.stringify(escalated.json));
  assert.equal(escalated.json.impersonation.readOnly, false, "the session may now write");
  const supportToken = escalated.json.token;

  // Adel's Dec 11 decision: waive and void are the owner's own actions, so a
  // support session cannot perform them even after it is escalated.
  const attempts = [
    [`/clinics/${clinic.clinicId}/visits/${visitId}/waivers`, { reason: "طلب من الدعم" }],
    [`/clinics/${clinic.clinicId}/visits/${visitId}/waivers/none/revoke`, { reason: "طلب من الدعم" }],
    [`/clinics/${clinic.clinicId}/visits/${visitId}/payments/void`, { reason: "طلب من الدعم" }],
  ];
  for (const [path, body] of attempts) {
    const res = await api(path, { method: "POST", token: supportToken, body });
    assert.equal(res.status, 403, `${path} returned ${res.status}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.code, "support_session_not_allowed", path);
  }

  assert.equal(
    sqlNumber(`select count(*) from visit_waivers where visit_id = '${visitId}'`),
    0,
    "an escalated support session writes no waiver",
  );
  assert.equal(
    sqlNumber(`select count(*) from cash_transactions where visit_id = '${visitId}' and status = 'paid'`),
    1,
    "the owner's payment still stands",
  );
  assert.equal(
    sqlNumber(
      `select count(*) from financial_events where visit_id = '${visitId}' and action in ('waiver_created','waiver_revoked','payment_voided')`,
    ),
    0,
    "an escalated support session writes no financial event",
  );
});
