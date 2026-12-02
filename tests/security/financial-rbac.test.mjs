/**
 * Financial RBAC tests (see FINANCIAL_RBAC.md).
 *
 * Runs the real Express app (artifacts/api-server/dist/index.mjs) against a
 * throwaway PostgreSQL database and locks in the financial permission matrix:
 *   - only owner-level roles see daily cash totals, transactions and reports;
 *   - only desk roles (reception/management) record money or mark paid;
 *   - voiding, waiving and editing recorded payments are owner-level;
 *   - duplicate payments are rejected;
 *   - marking a visit paid at checkout syncs the cash ledger;
 *   - cross-tenant access is denied on every financial endpoint.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, PostgreSQL
 * with the schema applied (drizzle-kit push), and DATABASE_URL pointing at a
 * throwaway database. Run via `pnpm run test:security`. Never production data.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.FIN_RBAC_TEST_PORT ?? 18101);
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
  // Versioned prices make walk-in check-ins resolvable (no zero invention).
  sql(`insert into clinic_visit_prices(id,clinic_id,visit_type,doctor_id,amount,currency,effective_from,created_by) values
    ('${owner.clinicId}-fr-1','${owner.clinicId}','New Consultation',null,'300.00','EGP',now(),'${owner.userId}'),
    ('${owner.clinicId}-fr-2','${owner.clinicId}','Follow-up',null,'80.00','EGP',now(),'${owner.userId}') on conflict do nothing`);
  other = await registerClinic("owner-b"); // second tenant
  secretary = addStaff(owner.clinicId, "secretary");
  nurse = addStaff(owner.clinicId, "nurse");
  assistant = addStaff(owner.clinicId, "assistant");
  doctor = addStaff(owner.clinicId, "doctor"); // invited doctor, not the founder
  manager = addStaff(owner.clinicId, "manager");
  admin = addStaff(owner.clinicId, "admin"); // legacy owner alias
});

after(() => {
  server?.kill("SIGTERM");
});

let owner, other, secretary, nurse, assistant, doctor, manager, admin;
// Running ledger expectation for clinic A's shift today; tests run in order.
const ledger = { collected: 0, paid: 0, unpaid: 0, free: 0 };

const A = (p = "") => `/clinics/${owner.clinicId}${p}`;

async function daily(token = owner.token) {
  const r = await api(A("/cash-transactions/daily"), { token });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

function assertLedger(d) {
  assert.equal(Number(d.totalCollected), ledger.collected, "totalCollected");
  assert.equal(d.paidCount, ledger.paid, "paidCount");
  assert.equal(d.unpaidCount, ledger.unpaid, "unpaidCount");
  assert.equal(d.freeCount, ledger.free, "freeCount");
}

async function newPatient(name = "RBAC Patient") {
  const r = await api(A("/patients"), {
    method: "POST",
    token: owner.token,
    body: { name, phone: "01000000000", age: 40 },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}

async function checkIn(token, patientId, extra = {}) {
  return api(A("/patients/register-and-queue"), {
    method: "POST",
    token,
    body: { patientId, ...extra },
  });
}

test("unauthenticated and cross-tenant requests are rejected on financial endpoints", async () => {
  assert.equal((await api(A("/cash-transactions/daily"))).status, 401);
  assert.equal((await api(A("/cash-transactions/daily"), { token: "garbage" })).status, 401);
  assert.equal((await api(A("/finances"))).status, 401);
  assert.equal((await api(A("/cash-transactions/daily"), { token: other.token })).status, 403);
  assert.equal((await api(A("/finances"), { token: other.token })).status, 403);
  const p = await newPatient("Cross tenant target");
  const r = await api(A(`/patients/${p.id}`), {
    method: "PATCH",
    token: other.token,
    body: { status: "paid", paymentMethod: "cash" },
  });
  assert.equal(r.status, 403);
  const x = await api(A("/cash-transactions/some-id/status"), {
    method: "PATCH",
    token: other.token,
    body: { status: "paid" },
  });
  assert.equal(x.status, 403);
});

test("daily cash totals and the transaction list are owner-level only", async () => {
  for (const staff of [secretary, nurse, assistant, doctor]) {
    const r = await api(A("/cash-transactions/daily"), { token: staff.token });
    assert.equal(r.status, 403, `${staff.role} must not see daily totals`);
  }
  for (const priv of [owner, manager, admin]) {
    const r = await api(A("/cash-transactions/daily"), { token: priv.token });
    assert.equal(r.status, 200, `${priv.role ?? "founder"} should see daily totals`);
  }
});

test("recording collected cash at check-in is desk work; clinical roles queue unpaid", async () => {
  // Secretary at the desk records collected cash.
  let r = await api(A("/patients/register-and-queue"), {
    method: "POST",
    token: secretary.token,
    body: { name: "Desk Cash", phone: "01000000001", age: 30, cashCollected: true, collectedAmount: 200 },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.paymentStatus, "paid");
  assert.equal(Number(r.json.paymentAmount), 200);
  ledger.collected += 200;
  ledger.paid += 1;
  assertLedger(await daily());

  // A nurse asking for "cash collected" is queued unpaid instead: no error,
  // but no money is recorded by a clinical role.
  r = await api(A("/patients/register-and-queue"), {
    method: "POST",
    token: nurse.token,
    body: { name: "Nurse Arrival", phone: "01000000002", age: 31, cashCollected: true, collectedAmount: 150 },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.paymentStatus, "unpaid");
  assert.equal(r.json.paymentReceivedAt, null);
  ledger.unpaid += 1;
  assertLedger(await daily());

  // Same for an invited (non-founder) doctor.
  r = await api(A("/patients/register-and-queue"), {
    method: "POST",
    token: doctor.token,
    body: { name: "Doctor Arrival", phone: "01000000003", age: 32, cashCollected: true, collectedAmount: 150 },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.paymentStatus, "unpaid");
  ledger.unpaid += 1;
  assertLedger(await daily());

  // Transactions carry no collector for the forced-unpaid arrivals.
  const d = await daily();
  const nurseTxn = d.transactions.find((t) => t.patient_id === r.json.id || t.patientId === r.json.id);
  assert.ok(nurseTxn);
  assert.equal(nurseTxn.status, "unpaid");
});

test("unpaid and free registration stay restricted", async () => {
  const p1 = await newPatient("No Pay");
  assert.equal((await checkIn(secretary.token, p1.id, { cashCollected: false })).status, 403);
  const p2 = await newPatient("Free Ride");
  assert.equal((await checkIn(secretary.token, p2.id, { cashCollected: false, paymentStatus: "free" })).status, 403);
  const p3 = await newPatient("Doctor Unpaid");
  assert.equal((await checkIn(doctor.token, p3.id, { cashCollected: false })).status, 201);
  ledger.unpaid += 1;
  const p4 = await newPatient("Owner Waived");
  const r = await checkIn(owner.token, p4.id, { cashCollected: false, paymentStatus: "free" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.paymentStatus, "free");
  ledger.free += 1;
  assertLedger(await daily());
});

let checkoutTxnId;

test("marking paid at checkout is desk work and syncs the cash ledger", async () => {
  const p = await newPatient("Checkout Patient");
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const appt = await api(A("/appointments"), {
    method: "POST",
    token: owner.token,
    body: { patientId: p.id, date, time: "12:00", type: "Follow-up", fee: 125 },
  });
  assert.equal(appt.status, 201, JSON.stringify(appt.json));
  const check = await checkIn(doctor.token, p.id, { appointmentId: appt.json.id });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(check.json.paymentStatus, "unpaid");
  ledger.unpaid += 1;

  const before = await daily();
  const txn = before.transactions.find((t) => (t.patient_id ?? t.patientId) === p.id);
  assert.ok(txn, "check-in must create a ledger row");
  checkoutTxnId = txn.id;

  for (const staff of [nurse, assistant, doctor]) {
    const r = await api(A(`/patients/${p.id}`), {
      method: "PATCH",
      token: staff.token,
      body: { status: "paid", paymentMethod: "cash" },
    });
    assert.equal(r.status, 403, `${staff.role} must not mark paid`);
  }
  assertLedger(await daily());

  const r = await api(A(`/patients/${p.id}`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid", paymentMethod: "cash" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.paymentStatus, "paid");
  ledger.collected += 125;
  ledger.paid += 1;
  ledger.unpaid -= 1;
  const afterPaid = await daily();
  assertLedger(afterPaid);
  const updated = afterPaid.transactions.find((t) => t.id === checkoutTxnId);
  assert.equal(updated.status, "paid", "checkout collection must mark the ledger row paid");
  assert.equal(Number(updated.amount), 125, "the recorded fee is kept, not zeroed or invented");
  return p;
});

test("duplicate payments are rejected", async () => {
  const d = await daily();
  const paidTxn = d.transactions.find((t) => t.id === checkoutTxnId);
  assert.equal(paidTxn.status, "paid");
  const patientId = paidTxn.patient_id ?? paidTxn.patientId;

  const again = await api(A(`/patients/${patientId}`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid", paymentMethod: "cash" },
  });
  assert.equal(again.status, 409, "re-marking a paid visit paid must conflict");

  const dup = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid" },
  });
  assert.equal(dup.status, 409);
  assertLedger(await daily());
});

test("editing a recorded payment is owner-level only", async () => {
  const d = await daily();
  const paidTxn = d.transactions.find((t) => t.id === checkoutTxnId);
  const patientId = paidTxn.patient_id ?? paidTxn.patientId;

  // The desk cannot rewrite the method of a payment already recorded.
  const editByDesk = await api(A(`/patients/${patientId}`), {
    method: "PATCH",
    token: secretary.token,
    body: { paymentMethod: "card" },
  });
  assert.equal(editByDesk.status, 403, "the desk must not edit a recorded payment");

  // The founding owner can.
  const editByOwner = await api(A(`/patients/${patientId}`), {
    method: "PATCH",
    token: owner.token,
    body: { paymentMethod: "card" },
  });
  assert.equal(editByOwner.status, 200, JSON.stringify(editByOwner.json));
  assert.equal(editByOwner.json.paymentMethod, "card");
  assertLedger(await daily());
});

test("cash transaction status transitions follow the matrix", async () => {
  // The transaction is paid (from the checkout test).
  const voidByDesk = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "unpaid" },
  });
  assert.equal(voidByDesk.status, 403, "the desk must not void");

  const waiveByNurse = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: nurse.token,
    body: { status: "free" },
  });
  assert.equal(waiveByNurse.status, 403);

  const voidByManager = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: manager.token,
    body: { status: "unpaid" },
  });
  assert.equal(voidByManager.status, 200, JSON.stringify(voidByManager.json));
  ledger.collected -= 125;
  ledger.paid -= 1;
  ledger.unpaid += 1;

  const collectByDesk = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid" },
  });
  assert.equal(collectByDesk.status, 200, JSON.stringify(collectByDesk.json));
  assert.equal(collectByDesk.json.paymentMethod, "cash");
  ledger.collected += 125;
  ledger.paid += 1;
  ledger.unpaid -= 1;

  const paidByDoctor = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: doctor.token,
    body: { status: "unpaid" },
  });
  assert.equal(paidByDoctor.status, 403, "a doctor must not void transactions");

  const waiveByManager = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: manager.token,
    body: { status: "free" },
  });
  assert.equal(waiveByManager.status, 200);
  ledger.collected -= 125;
  ledger.paid -= 1;
  ledger.free += 1;

  const recollectByDesk = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid", paymentMethod: "vodafone_cash" },
  });
  assert.equal(recollectByDesk.status, 200);
  assert.equal(recollectByDesk.json.paymentMethod, "vodafone_cash");
  ledger.collected += 125;
  ledger.paid += 1;
  ledger.free -= 1;

  const badStatus = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: owner.token,
    body: { status: "maybe" },
  });
  assert.equal(badStatus.status, 400);

  const missing = await api(A("/cash-transactions/does-not-exist/status"), {
    method: "PATCH",
    token: owner.token,
    body: { status: "paid" },
  });
  assert.equal(missing.status, 404);

  const crossTenant = await api(A(`/cash-transactions/${checkoutTxnId}/status`), {
    method: "PATCH",
    token: other.token,
    body: { status: "paid" },
  });
  assert.equal(crossTenant.status, 403);

  assertLedger(await daily());
});

test("manual finance records and reports are owner-level only", async () => {
  for (const staff of [secretary, nurse, assistant, doctor]) {
    assert.equal((await api(A("/finances"), { token: staff.token })).status, 403, staff.role);
    const post = await api(A("/finances"), {
      method: "POST",
      token: staff.token,
      body: { type: "income", category: "consultation", amount: 500, description: "sneaky", date: "2026-12-02" },
    });
    assert.equal(post.status, 403, `${staff.role} must not create finance records`);
  }

  const today = new Date().toISOString().slice(0, 10);
  for (const priv of [owner, manager, admin]) {
    const r = await api(A("/finances"), {
      method: "POST",
      token: priv.token,
      body: { type: "income", category: "consultation", amount: 500, description: "recorded", date: today },
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
  }
  const list = await api(A("/finances"), { token: owner.token });
  assert.equal(list.status, 200);
  assert.equal(list.json.totalIncome, 1500);

  // The dashboard hides revenue and expenses from non-finance roles.
  const staffDash = await api(A("/dashboard"), { token: secretary.token });
  assert.equal(staffDash.status, 200);
  assert.equal(staffDash.json.monthlyRevenue, 0);
  assert.equal(staffDash.json.monthlyExpenses, 0);
  const ownerDash = await api(A("/dashboard"), { token: owner.token });
  assert.equal(ownerDash.json.monthlyRevenue, 1500);
});

test("a visit with no configured price is price_not_configured until collected, never rewritten", async () => {
  // A walk-in whose visit type has no price in the list: no amount is
  // invented, no zero collection is recorded, checkout without an amount
  // stays blocked.
  const p = await newPatient("Walk In");
  const check = await checkIn(secretary.token, p.id, { visitType: "Emergency" });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(check.json.paymentStatus, "price_not_configured");
  assert.equal(check.json.paymentAmount, null, "no zero is recorded as a real price");
  let d = await daily();
  assert.equal(
    d.transactions.filter((t) => (t.patient_id ?? t.patientId) === p.id).length,
    0,
    "no ledger row is auto-created",
  );

  // A clinical role still cannot collect, even supplying an amount.
  const byNurse = await api(A(`/patients/${p.id}`), {
    method: "PATCH",
    token: nurse.token,
    body: { status: "paid", paymentMethod: "cash", paymentAmount: 175 },
  });
  assert.equal(byNurse.status, 403);

  // Marking paid with no amount stays blocked while nothing is configured.
  const blockedPay = await api(A(`/patients/${p.id}`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid", paymentMethod: "cash" },
  });
  assert.notEqual(blockedPay.status, 200, "paid with no amount anywhere is refused");

  // The desk settles the visit with an explicit collected amount; the real
  // collection is recorded as a paid row.
  const r = await api(A(`/patients/${p.id}`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid", paymentMethod: "cash", paymentAmount: 175 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.paymentStatus, "paid");
  assert.equal(Number(r.json.paymentAmount), 175, "collected amount settles the visit");
  ledger.collected += 175;
  ledger.paid += 1;
  d = await daily();
  assertLedger(d);
  const txn = d.transactions.find((t) => (t.patient_id ?? t.patientId) === p.id);
  assert.equal(Number(txn.amount), 175, "ledger row carries the collected amount");
  assert.equal(txn.status, "paid");

  // A recorded amount is never rewritten by a later request (audit).
  const rewrite = await api(A(`/patients/${p.id}`), {
    method: "PATCH",
    token: owner.token,
    body: { paymentAmount: 999 },
  });
  assert.equal(rewrite.status, 200, JSON.stringify(rewrite.json));
  assert.equal(Number(rewrite.json.paymentAmount), 175, "recorded amount is preserved");
  assertLedger(await daily());
});

test("collecting after a waiver records the collected amount", async () => {
  const p = await newPatient("Waived Then Paid");
  const check = await checkIn(owner.token, p.id, { cashCollected: false, paymentStatus: "free" });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  assert.equal(check.json.paymentStatus, "free");
  ledger.free += 1;

  const r = await api(A(`/patients/${p.id}`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid", paymentMethod: "instapay", paymentAmount: 150 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.paymentStatus, "paid");
  assert.equal(Number(r.json.paymentAmount), 150);
  ledger.collected += 150;
  ledger.paid += 1;
  ledger.free -= 1;
  assertLedger(await daily());
});

test("an appointment fee is never overwritten by a checkout amount", async () => {
  const p = await newPatient("Fee Protected");
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const appt = await api(A("/appointments"), {
    method: "POST",
    token: owner.token,
    body: { patientId: p.id, date, time: "13:00", type: "New Consultation", fee: 300 },
  });
  assert.equal(appt.status, 201, JSON.stringify(appt.json));
  const check = await checkIn(doctor.token, p.id, { appointmentId: appt.json.id });
  assert.equal(check.status, 201, JSON.stringify(check.json));
  ledger.unpaid += 1;

  const r = await api(A(`/patients/${p.id}`), {
    method: "PATCH",
    token: secretary.token,
    body: { status: "paid", paymentMethod: "cash", paymentAmount: 999 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(Number(r.json.paymentAmount), 300, "the appointment fee is kept, not the sent amount");
  ledger.collected += 300;
  ledger.paid += 1;
  ledger.unpaid -= 1;
  const d = await daily();
  assertLedger(d);
  const txn = d.transactions.find((t) => (t.patient_id ?? t.patientId) === p.id);
  assert.equal(Number(txn.amount), 300, "ledger keeps the appointment fee");
});
