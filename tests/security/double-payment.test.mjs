/**
 * A1 - double payment under concurrency (audit finding, financial).
 *
 * The audit sent five parallel PATCH status=paid requests for one 300 EGP visit.
 * All five returned 200, five rows landed in the cash ledger, and the day's
 * total read 1500 instead of 300. Cause: the "already paid" check read the
 * patient row outside the transaction, without a lock, so every request saw an
 * unpaid visit.
 *
 * This suite locks the fix in:
 *   - five concurrent "mark paid" requests record exactly one payment;
 *   - the other four are rejected with 409 and change nothing;
 *   - the day's total counts the visit once;
 *   - the ledger row carries the visit id, and the database itself refuses a
 *     second ledger row for the same visit;
 *   - two different visits on the same day still record separately;
 *   - a payment lands on the row bound to the visit being paid, never on the
 *     newer open row of another visit for the same patient on the same day;
 *   - a legacy visit (no visit id, ledger row with visit_id NULL) gets that row
 *     linked to its visit inside the payment transaction, once, under
 *     concurrency;
 *   - two legacy rows for the same shift are refused with a clear message
 *     instead of a guessed row or a second payment.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, PostgreSQL with
 * the schema applied (drizzle-kit push), and DATABASE_URL pointing at a throwaway
 * database. Run via `pnpm run test:security`. Never production data.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.DOUBLE_PAY_TEST_PORT ?? 18107);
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

async function registerClinic(prefix) {
  const res = await api("/auth/register", {
    method: "POST",
    body: {
      email: uniqueEmail(prefix),
      password: "correct horse battery staple",
      clinicName: "Double Payment Clinic",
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

  owner = await registerClinic("double-pay");
  sql(`insert into clinic_visit_prices(id,clinic_id,visit_type,doctor_id,amount,currency,effective_from,created_by) values
    ('${owner.clinicId}-dp-1','${owner.clinicId}','New Consultation',null,'300.00','EGP',now(),'${owner.userId}') on conflict do nothing`);
});

after(() => {
  server?.kill("SIGTERM");
});

let owner;
const A = (p = "") => `/clinics/${owner.clinicId}${p}`;

async function newPatient(name) {
  const r = await api(A("/patients"), { method: "POST", token: owner.token, body: { name, phone: "01000000000", age: 40 } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}

async function checkIn(patientId) {
  const r = await api(A("/patients/register-and-queue"), { method: "POST", token: owner.token, body: { patientId } });
  assert.ok([200, 201].includes(r.status), `check-in failed: ${JSON.stringify(r.json)}`);
  return r.json;
}

function markPaid(patientId) {
  return api(A(`/patients/${patientId}`), { method: "PATCH", token: owner.token, body: { status: "paid", paymentMethod: "cash" } });
}

test("five concurrent 'mark paid' requests record exactly one payment", async () => {
  const patient = await newPatient("Concurrent Payer");
  await checkIn(patient.id);

  const before = Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}'`));
  assert.equal(before, 1, "check-in writes one unpaid ledger row");

  const results = await Promise.all(Array.from({ length: 5 }, () => markPaid(patient.id)));
  const ok = results.filter((r) => r.status === 200);
  const conflict = results.filter((r) => r.status === 409);
  assert.equal(ok.length, 1, `expected exactly one success, got ${JSON.stringify(results.map((r) => [r.status, r.json]))}`);
  assert.equal(conflict.length, 4, `the other four must be rejected as already paid: ${JSON.stringify(results.map((r) => r.status))}`);

  const rows = Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}'`));
  assert.equal(rows, 1, "one visit must keep exactly one ledger row");
  const paidRows = Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}' and status='paid'`));
  assert.equal(paidRows, 1);

  const daily = await api(A("/cash-transactions/daily"), { token: owner.token });
  assert.equal(daily.status, 200, JSON.stringify(daily.json));
  assert.equal(Number(daily.json.totalCollected), 300, "the day's total counts the visit once");

  const visitId = sql(`select active_visit_id from patients where id='${patient.id}'`);
  assert.ok(visitId, "the visit carries an id");
  const ledgerVisit = sql(`select visit_id from cash_transactions where patient_id='${patient.id}'`);
  assert.equal(ledgerVisit, visitId, "the ledger row carries the same visit id");
});

test("the database rejects a second ledger row for the same visit", async () => {
  const patient = await newPatient("Direct Insert");
  await checkIn(patient.id);
  const visitId = sql(`select active_visit_id from patients where id='${patient.id}'`);
  assert.ok(visitId);
  assert.throws(
    () =>
      sql(
        `insert into cash_transactions (id,clinic_id,patient_id,visit_id,visit_type,amount,status,shift_date) ` +
          `values ('${randomUUID()}','${owner.clinicId}','${patient.id}','${visitId}','New Consultation','300.00','paid','2026-12-04')`,
      ),
    /duplicate key|unique constraint/i,
    "the unique index on (clinic_id, visit_id) must refuse the second row",
  );
});

test("two visits on the same day still record separately", async () => {
  const first = await newPatient("Same Day One");
  await checkIn(first.id);
  assert.equal((await markPaid(first.id)).status, 200);

  const second = await newPatient("Same Day Two");
  await checkIn(second.id);
  assert.equal((await markPaid(second.id)).status, 200, "a different visit is not blocked by the first");

  const visitIds = sql(`select count(distinct visit_id) from cash_transactions where clinic_id='${owner.clinicId}' and status='paid'`);
  assert.ok(Number(visitIds) >= 3, `each paid visit keeps its own ledger row (got ${visitIds})`);
});

test("a payment lands on the visit's own ledger row, not another visit's newer row", async () => {
  const patient = await newPatient("Two Visits One Day");
  await checkIn(patient.id);
  const visitA = sql(`select active_visit_id from patients where id='${patient.id}'`);
  // Visit A finishes without being collected, then the patient comes back the
  // same day: the second arrival writes a second visit id and a second row.
  const completed = await api(A(`/patients/${patient.id}`), {
    method: "PATCH",
    token: owner.token,
    body: { status: "completed" },
  });
  assert.equal(completed.status, 200, `completing visit A failed: ${JSON.stringify(completed.json)}`);
  await checkIn(patient.id);
  const visitB = sql(`select active_visit_id from patients where id='${patient.id}'`);
  assert.ok(visitA && visitB && visitA !== visitB, "each arrival gets its own visit id");
  assert.equal(Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}'`)), 2, "each visit keeps its own ledger row");
  assert.equal(Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}' and status='unpaid'`)), 2);

  // The desk collects for the earlier visit, still open in the queue. The API
  // identifies the visit through patients.active_visit_id, so the fixture puts
  // visit A back as the payable one. Row B is the newer row, which is exactly
  // what a "newest open row for this patient" lookup would have taken.
  sql(`update patients set active_visit_id='${visitA}', status='waiting', payment_status='unpaid', payment_amount='300.00' where id='${patient.id}'`);
  assert.equal((await markPaid(patient.id)).status, 200, "the earlier visit can be collected");
  assert.equal(sql(`select status from cash_transactions where visit_id='${visitA}'`), "paid", "visit A's own row is the one marked paid");
  assert.equal(sql(`select status from cash_transactions where visit_id='${visitB}'`), "unpaid", "the other visit's row is untouched");

  // Then the second visit is collected.
  sql(`update patients set active_visit_id='${visitB}', status='waiting', payment_status='unpaid', payment_amount='300.00' where id='${patient.id}'`);
  assert.equal((await markPaid(patient.id)).status, 200, "the second visit can still be collected");
  assert.equal(sql(`select status from cash_transactions where visit_id='${visitB}'`), "paid");
  assert.equal(Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}'`)), 2, "no third row is created");
  assert.equal(Number(sql(`select sum(amount) from cash_transactions where patient_id='${patient.id}' and status='paid'`)), 600, "both collections are counted once each");
});

test("a legacy unbound ledger row is never rewritten: the collection stops and asks for reconciliation", async () => {
  const patient = await newPatient("Legacy Payer");
  await checkIn(patient.id);
  // Rewind the visit to its pre-migration shape: the ledger row has no visit id
  // and the patient row has no active visit id.
  sql(`update cash_transactions set visit_id=null where patient_id='${patient.id}'`);
  sql(`update patients set active_visit_id=null, status='waiting', payment_status='unpaid', payment_amount='300.00' where id='${patient.id}'`);
  const before = sql(`select status || '|' || coalesce(visit_id,'NULL') || '|' || amount || '|' || coalesce(payment_method,'NULL') from cash_transactions where patient_id='${patient.id}'`);
  const visitsBefore = Number(sql(`select count(*) from visits where patient_id='${patient.id}'`));
  const eventsBefore = Number(sql(`select count(*) from financial_events where patient_id='${patient.id}'`));

  // Dec 11 2026, approved by Adel: legacy rows are read-only. The collection
  // stops with a clear code and nothing is changed - no status, no amount, no
  // visit id, no new row, no financial event.
  const results = await Promise.all(Array.from({ length: 5 }, () => markPaid(patient.id)));
  assert.ok(
    results.every((r) => r.status === 409),
    `every request must be refused: ${JSON.stringify(results.map((r) => [r.status, r.json]))}`,
  );
  assert.ok(
    results.every((r) => r.json?.code === "legacy_row_read_only"),
    `every refusal carries the code: ${JSON.stringify(results.map((r) => r.json?.code))}`,
  );

  const after = sql(`select status || '|' || coalesce(visit_id,'NULL') || '|' || amount || '|' || coalesce(payment_method,'NULL') from cash_transactions where patient_id='${patient.id}'`);
  assert.equal(after, before, "the legacy row is byte-for-byte unchanged");
  assert.equal(Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}'`)), 1, "no second payment row is created");
  assert.equal(sql(`select payment_status from patients where id='${patient.id}'`), "unpaid", "the patient stays unpaid");
  assert.equal(sql(`select active_visit_id from patients where id='${patient.id}'`), "", "no visit id is minted and left behind");
  assert.equal(Number(sql(`select count(*) from visits where patient_id='${patient.id}'`)), visitsBefore, "no visit is opened by the refused collection");
  assert.equal(Number(sql(`select count(*) from financial_events where patient_id='${patient.id}'`)), eventsBefore, "no financial event is written");
});

test("two legacy rows without a visit are refused instead of guessed", async () => {
  const patient = await newPatient("Ambiguous Legacy");
  await checkIn(patient.id);
  const shift = sql(`select shift_date from cash_transactions where patient_id='${patient.id}'`);
  sql(`update cash_transactions set visit_id=null where patient_id='${patient.id}'`);
  sql(`insert into cash_transactions (id,clinic_id,patient_id,visit_id,visit_type,amount,status,shift_date) values ('${randomUUID()}','${owner.clinicId}','${patient.id}',null,'New Consultation','200.00','unpaid','${shift}')`);
  sql(`update patients set active_visit_id=null, status='waiting', payment_status='unpaid', payment_amount='300.00' where id='${patient.id}'`);

  const results = await Promise.all(Array.from({ length: 3 }, () => markPaid(patient.id)));
  assert.ok(
    results.every((r) => r.status === 409),
    `every request must be refused: ${JSON.stringify(results.map((r) => [r.status, r.json]))}`,
  );
  assert.match(String(results[0].json?.error ?? ""), /more than one legacy cash row/i, "the reason names the ambiguity");
  assert.equal(sql(`select payment_status from patients where id='${patient.id}'`), "unpaid", "the patient stays unpaid");
  assert.equal(sql(`select active_visit_id from patients where id='${patient.id}'`), "", "the minted visit id is rolled back");
  assert.equal(Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}'`)), 2, "no payment row is added");
  assert.equal(Number(sql(`select count(*) from cash_transactions where patient_id='${patient.id}' and status='paid'`)), 0, "neither legacy row is marked paid");
});
