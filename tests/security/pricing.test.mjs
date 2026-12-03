/**
 * Security tests for versioned visit pricing.
 *
 * Locks in the approved pricing rules:
 *   - writing prices and reading the price history are owner-level only;
 *     resolving the current price works for the desk;
 *   - a visit with no configured price is price_not_configured (NULL amount,
 *     no auto zero ledger row) and checkout without an amount stays blocked;
 *   - setting a price re-prices open visits waiting on one;
 *   - price rows are append-only: no update/delete route exists, and recorded
 *     payments are never rewritten.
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
const PORT = Number(process.env.SECURITY_TEST_PORT ?? 18097);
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

async function registerClinic(prefix) {
  const email = uniqueEmail(prefix);
  const password = "correct horse battery staple";
  const res = await api("/auth/register", {
    method: "POST",
    body: { email, password, clinicName: "Pricing Test Clinic", ownerName: "Test Doctor", specialty: "Cardiology", whatsappNumber: "+201000000000" },
  });
  assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.json)}`);
  const userId = res.json.user.id;
  const clinicId = sql(`SELECT clinic_id FROM users WHERE id='${userId}'`);
  sql(`UPDATE clinics SET status='active' WHERE id='${clinicId}'`);
  sql(`UPDATE users SET email_verified_at=now() WHERE id='${userId}'`);
  return { email, password, token: res.json.token, userId, clinicId };
}

function tokenFor(id) {
  const p = Buffer.from(JSON.stringify({ sub: id, exp: Date.now() + 3600000, iat: Date.now() })).toString("base64url");
  return `${p}.${createHmac("sha256", SECRET).update(p).digest("base64url")}`;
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

test("writing prices and history are owner-level only; resolving works for the desk", async () => {
  const owner = await registerClinic("prices-acl");
  const secretary = addStaff(owner.clinicId, "secretary");

  const denied = await api(`/clinics/${owner.clinicId}/prices`, {
    method: "POST",
    token: secretary.token,
    body: { visitType: "Follow-up", amount: 150 },
  });
  assert.equal(denied.status, 403, "desk roles cannot write prices");

  const created = await api(`/clinics/${owner.clinicId}/prices`, {
    method: "POST",
    token: owner.token,
    body: { visitType: "Follow-up", amount: 150 },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(Number(created.json.amount), 150);
  assert.equal(created.json.currency, "EGP");

  const resolved = await api(
    `/clinics/${owner.clinicId}/prices/resolve?visitType=${encodeURIComponent("Follow-up")}`,
    { token: secretary.token },
  );
  assert.equal(resolved.status, 200);
  assert.equal(resolved.json.configured, true);
  assert.equal(Number(resolved.json.price.amount), 150);

  const missing = await api(
    `/clinics/${owner.clinicId}/prices/resolve?visitType=${encodeURIComponent("Emergency")}`,
    { token: secretary.token },
  );
  assert.equal(missing.status, 200);
  assert.equal(missing.json.configured, false);
  assert.equal(missing.json.price, null);

  const historyDenied = await api(`/clinics/${owner.clinicId}/prices`, {
    token: secretary.token,
  });
  assert.equal(historyDenied.status, 403, "desk roles cannot read the price history");

  const history = await api(`/clinics/${owner.clinicId}/prices`, {
    token: owner.token,
  });
  assert.equal(history.status, 200);
  assert.ok(Array.isArray(history.json), "owner can read the price history");
  assert.equal(history.json.length, 1);
  assert.equal(Number(history.json[0].amount), 150);
});

test("unpriced visits are price_not_configured and re-priced when a price appears", async () => {
  const owner = await registerClinic("prices-flow");
  const C = `/clinics/${owner.clinicId}`;

  const patient = await api(`${C}/patients`, {
    method: "POST",
    token: owner.token,
    body: { name: "Unpriced Arrival", phone: "01000000009", age: 44 },
  });
  assert.equal(patient.status, 201, JSON.stringify(patient.json));

  const check = await api(`${C}/patients/register-and-queue`, {
    method: "POST",
    token: owner.token,
    body: { patientId: patient.json.id, visitType: "Emergency" },
  });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(check.json.paymentStatus, "price_not_configured");
  assert.equal(check.json.paymentAmount, null, "no zero recorded as a price");
  assert.equal(
    sql(`SELECT count(*) FROM cash_transactions WHERE patient_id='${patient.json.id}'`),
    "0",
    "no auto zero collection",
  );
  assert.equal(
    sql(`SELECT fee IS NULL AND price_id IS NULL FROM appointments WHERE id='${check.json.activeAppointmentId}'`),
    "t",
  );

  // Checkout without an amount is blocked.
  const blocked = await api(`${C}/patients/${patient.json.id}`, {
    method: "PATCH",
    token: owner.token,
    body: { status: "paid", paymentMethod: "cash" },
  });
  assert.notEqual(blocked.status, 200);

  // Management sets the price: the open visit is re-priced, history untouched.
  const price = await api(`${C}/prices`, {
    method: "POST",
    token: owner.token,
    body: { visitType: "Emergency", amount: 250 },
  });
  assert.equal(price.status, 201, JSON.stringify(price.json));
  assert.equal(sql(`SELECT payment_status FROM patients WHERE id='${patient.json.id}'`), "unpaid");
  assert.equal(sql(`SELECT payment_amount FROM patients WHERE id='${patient.json.id}'`), "250.00");
  assert.equal(
    sql(`SELECT fee, price_id FROM appointments WHERE id='${check.json.activeAppointmentId}'`),
    `250.00|${price.json.id}`,
  );

  // Now checkout collects the configured price.
  const paid = await api(`${C}/patients/${patient.json.id}`, {
    method: "PATCH",
    token: owner.token,
    body: { status: "paid", paymentMethod: "cash" },
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.json));
  assert.equal(Number(paid.json.paymentAmount), 250);

  // A newer price version does not rewrite the recorded payment or the ledger.
  const newer = await api(`${C}/prices`, {
    method: "POST",
    token: owner.token,
    body: { visitType: "Emergency", amount: 400, effectiveFrom: new Date(Date.now() + 60_000).toISOString() },
  });
  assert.equal(newer.status, 201);
  assert.equal(sql(`SELECT payment_amount FROM patients WHERE id='${patient.json.id}'`), "250.00");
  assert.equal(
    sql(`SELECT count(*) FROM cash_transactions WHERE patient_id='${patient.json.id}' AND amount='250.00'`),
    "1",
  );

  // Prices are append-only: there is nothing to update or delete with.
  const patch = await api(`${C}/prices/${price.json.id}`, {
    method: "PATCH",
    token: owner.token,
    body: { amount: 1 },
  });
  assert.equal(patch.status, 404, "no price update route");
});

test("a doctor-specific price beats the clinic-wide one at check-in", async () => {
  const owner = await registerClinic("prices-doctor");
  const C = `/clinics/${owner.clinicId}`;

  await api(`${C}/prices`, { method: "POST", token: owner.token, body: { visitType: "Follow-up", amount: 100 } });
  const doctorPrice = await api(`${C}/prices`, {
    method: "POST",
    token: owner.token,
    body: { visitType: "Follow-up", doctorId: owner.userId, amount: 220 },
  });
  assert.equal(doctorPrice.status, 201, JSON.stringify(doctorPrice.json));

  const patient = await api(`${C}/patients`, {
    method: "POST",
    token: owner.token,
    body: { name: "Doctor Visit", phone: "01000000008", age: 51 },
  });
  assert.equal(patient.status, 201);
  const check = await api(`${C}/patients/register-and-queue`, {
    method: "POST",
    token: owner.token,
    body: { patientId: patient.json.id, visitType: "Follow-up", doctorId: owner.userId },
  });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(Number(check.json.paymentAmount), 220, "doctor-specific price wins");

  const other = await api(`${C}/patients`, {
    method: "POST",
    token: owner.token,
    body: { name: "Walk In", phone: "01000000007", age: 29 },
  });
  const check2 = await api(`${C}/patients/register-and-queue`, {
    method: "POST",
    token: owner.token,
    body: { patientId: other.json.id, visitType: "Follow-up" },
  });
  assert.equal(check2.status, 201);
  assert.equal(Number(check2.json.paymentAmount), 100, "clinic-wide price applies without a doctor");
});
