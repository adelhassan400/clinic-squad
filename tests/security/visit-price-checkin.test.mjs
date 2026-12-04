/**
 * Security tests for the visit price used at check-in.
 *
 * Locks in the approved pricing rules for an arrival:
 *   - the amount a visit is charged is the clinic's saved price, never a
 *     client default: the appointment records that price row's id and the
 *     collected cash matches it;
 *   - when the client sends no amount, the server derives it from the price;
 *   - an amount the desk actually collected instead of the price is recorded
 *     as collected and is not linked to a price row;
 *   - with no price configured, a cash-collected arrival is queued unpaid and
 *     flagged price_not_configured (NULL amount, no zero ledger row), and
 *     checkout stays blocked until management sets a price.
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
const PORT = Number(process.env.SECURITY_TEST_PORT ?? 18110);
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
    body: { email, password, clinicName: "Visit Price Test Clinic", ownerName: "Test Doctor", specialty: "Cardiology", whatsappNumber: "+201000000000" },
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

async function setPrice(clinicId, token, visitType, amount) {
  const res = await api(`/clinics/${clinicId}/prices`, {
    method: "POST",
    token,
    body: { visitType, amount },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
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

test("a cash-collected walk-in is charged the clinic price and records its price_id", async () => {
  const owner = await registerClinic("visit-price-cash");
  const C = `/clinics/${owner.clinicId}`;
  const price = await setPrice(owner.clinicId, owner.token, "New Consultation", 250);

  const check = await api(`${C}/patients/register-and-queue`, {
    method: "POST",
    token: owner.token,
    body: {
      name: "Priced Walk In",
      phone: "01000000031",
      age: 38,
      visitType: "New Consultation",
      cashCollected: true,
      collectedAmount: 250,
    },
  });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(check.json.paymentStatus, "paid");
  assert.equal(Number(check.json.paymentAmount), 250, "the collected amount is the clinic price");

  assert.equal(
    sql(`SELECT fee FROM appointments WHERE id='${check.json.activeAppointmentId}'`),
    "250.00",
    "the appointment carries the clinic price",
  );
  assert.equal(
    sql(`SELECT price_id FROM appointments WHERE id='${check.json.activeAppointmentId}'`),
    price.id,
    "the appointment links to the price row it was charged under",
  );
  assert.equal(
    sql(`SELECT amount FROM cash_transactions WHERE patient_id='${check.json.patientId ?? check.json.id}'`),
    "250.00",
  );
});

test("the server derives the amount from the price when the client sends none", async () => {
  const owner = await registerClinic("visit-price-derive");
  const C = `/clinics/${owner.clinicId}`;
  const price = await setPrice(owner.clinicId, owner.token, "Follow-up", 180);

  const check = await api(`${C}/patients/register-and-queue`, {
    method: "POST",
    token: owner.token,
    body: {
      name: "No Amount Sent",
      phone: "01000000032",
      age: 41,
      visitType: "Follow-up",
      cashCollected: true,
    },
  });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(Number(check.json.paymentAmount), 180, "the price is the amount, not a client default");
  assert.equal(
    sql(`SELECT fee, price_id FROM appointments WHERE id='${check.json.activeAppointmentId}'`),
    `180.00|${price.id}`,
  );
});

test("an amount the desk collected instead of the price is recorded as collected, with no price link", async () => {
  const owner = await registerClinic("visit-price-diff");
  const C = `/clinics/${owner.clinicId}`;
  await setPrice(owner.clinicId, owner.token, "New Consultation", 250);

  const check = await api(`${C}/patients/register-and-queue`, {
    method: "POST",
    token: owner.token,
    body: {
      name: "Discounted Walk In",
      phone: "01000000033",
      age: 33,
      visitType: "New Consultation",
      cashCollected: true,
      collectedAmount: 200,
    },
  });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(Number(check.json.paymentAmount), 200, "the cash actually taken is what is recorded");
  assert.equal(
    sql(`SELECT fee FROM appointments WHERE id='${check.json.activeAppointmentId}'`),
    "200.00",
  );
  assert.equal(
    sql(`SELECT price_id IS NULL FROM appointments WHERE id='${check.json.activeAppointmentId}'`),
    "t",
    "an amount that is not the clinic price is not linked to a price row",
  );
  assert.equal(
    sql(`SELECT amount FROM cash_transactions WHERE clinic_id='${owner.clinicId}'`),
    "200.00",
  );
});

test("with no price configured a cash arrival is queued unpaid, never as zero", async () => {
  const owner = await registerClinic("visit-price-none");
  const C = `/clinics/${owner.clinicId}`;

  const check = await api(`${C}/patients/register-and-queue`, {
    method: "POST",
    token: owner.token,
    body: {
      name: "Unpriced Walk In",
      phone: "01000000034",
      age: 26,
      visitType: "New Consultation",
      cashCollected: true,
    },
  });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(check.json.paymentStatus, "price_not_configured");
  assert.equal(check.json.paymentAmount, null, "no zero recorded as a price");
  assert.equal(
    sql(`SELECT fee IS NULL AND price_id IS NULL FROM appointments WHERE id='${check.json.activeAppointmentId}'`),
    "t",
  );
  assert.equal(
    sql(`SELECT count(*) FROM cash_transactions WHERE clinic_id='${owner.clinicId}'`),
    "0",
    "no zero collection",
  );

  // Checkout stays blocked until management sets a price.
  const blocked = await api(`${C}/patients/${check.json.id}`, {
    method: "PATCH",
    token: owner.token,
    body: { status: "paid", paymentMethod: "cash" },
  });
  assert.notEqual(blocked.status, 200);

  // The desk can still register an unpriced arrival without a 403, even when
  // it is not an owner-level role.
  const secretary = addStaff(owner.clinicId, "secretary");
  const desk = await api(`${C}/patients/register-and-queue`, {
    method: "POST",
    token: secretary.token,
    body: {
      name: "Desk Unpriced",
      phone: "01000000035",
      age: 47,
      visitType: "New Consultation",
      cashCollected: true,
    },
  });
  assert.equal(desk.status, 201, JSON.stringify(desk.json));
  assert.equal(desk.json.paymentStatus, "price_not_configured");

  // Setting the price re-prices the open visit and links the price row.
  const price = await setPrice(owner.clinicId, owner.token, "New Consultation", 200);
  assert.equal(
    sql(`SELECT payment_status, payment_amount FROM patients WHERE id='${desk.json.id}'`),
    "unpaid|200.00",
  );
  assert.equal(
    sql(`SELECT fee, price_id FROM appointments WHERE id='${desk.json.activeAppointmentId}'`),
    `200.00|${price.id}`,
  );
});
