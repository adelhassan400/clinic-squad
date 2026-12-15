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
const PORT = Number(process.env.APPT_TEST_PORT ?? 18200);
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

function uniqueEmail(prefix) {
  return `${prefix}-${Date.now()}-${randomBytes(3).toString("hex")}@example.com`;
}

function tokenFor(id) {
  const p = Buffer.from(
    JSON.stringify({ sub: id, exp: Date.now() + 3600000, iat: Date.now() }),
  ).toString("base64url");
  return `${p}.${createHmac("sha256", SECRET).update(p).digest("base64url")}`;
}

let owner, clinic;
const apptEndpoint = (p = "") => `/clinics/${clinic}/appointments${p}`;

async function makePatient(name = "Edit Test Patient") {
  const r = await api(`/clinics/${clinic}/patients`, {
    method: "POST",
    token: owner.token,
    body: { name, phone: "01000000000", age: 30 },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}

async function makeAppointment(patientId, overrides = {}) {
  const r = await api(apptEndpoint(), {
    method: "POST",
    token: owner.token,
    body: {
      patientId,
      date: "2026-12-20",
      time: "10:00",
      type: "New Consultation",
      fee: 300,
      ...overrides,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}

function makeMember(role) {
  const id = `${role}-${Date.now()}-${randomBytes(2).toString("hex")}`;
  sql(
    `insert into users(id,email,password_hash,name,role,clinic_id,is_blocked,email_verified_at) values('${id}','${id}@example.com','unused','Test','${role}','${clinic}',false,now())`,
  );
  return id;
}

// A visit opened from the appointment plus the ledger row that says it was
// collected. This is the state the guard must read: money already recorded.
function seedPaidVisit(appointmentId, patientId) {
  const visitId = `v-${Date.now()}-${randomBytes(2).toString("hex")}`;
  sql(
    `insert into visits(id,clinic_id,patient_id,appointment_id,visit_type,status,opened_by,time_zone_at_open,local_day) values('${visitId}','${clinic}','${patientId}','${appointmentId}','New Consultation','checked_in','${owner.userId}','Africa/Cairo',current_date)`,
  );
  sql(
    `insert into cash_transactions(id,clinic_id,patient_id,visit_id,visit_type,amount,status,shift_date) values('${visitId}-cash','${clinic}','${patientId}','${visitId}','New Consultation','300.00','paid',current_date::text)`,
  );
  return visitId;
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

  const email = uniqueEmail("appt-edit");
  const res = await api("/auth/register", {
    method: "POST",
    body: {
      email,
      password: "correct horse battery staple",
      clinicName: "Appointment Edit Clinic",
      ownerName: "Test Owner",
      specialty: "Cardiology",
      whatsappNumber: "+201000000000",
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  owner = { token: res.json.token, userId: res.json.user.id };
  clinic = sql(`select clinic_id from users where id='${owner.userId}'`);
  sql(`update clinics set status='active' where id='${clinic}'`);
});

after(() => {
  server?.kill("SIGTERM");
});

test("any clinic role can still reschedule an appointment that has no money on it", async () => {
  const assistant = makeMember("assistant");
  const p = await makePatient();
  const appt = await makeAppointment(p.id);
  const r = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: tokenFor(assistant),
    body: { time: "11:30" },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.time, "11:30");
});

test("a paid appointment cannot be rescheduled or repriced by any role", async () => {
  const assistant = makeMember("assistant");
  const p = await makePatient();
  const appt = await makeAppointment(p.id);
  seedPaidVisit(appt.id, p.id);

  const byAssistant = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: tokenFor(assistant),
    body: { time: "12:00" },
  });
  assert.equal(byAssistant.status, 409, JSON.stringify(byAssistant.json));
  assert.equal(byAssistant.json.code, "appointment_paid_immutable");

  const byOwnerDate = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: owner.token,
    body: { date: "2026-12-21" },
  });
  assert.equal(byOwnerDate.status, 409, JSON.stringify(byOwnerDate.json));

  const byOwnerFee = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: owner.token,
    body: { fee: 500 },
  });
  assert.equal(byOwnerFee.status, 409, JSON.stringify(byOwnerFee.json));

  const stored = sql(
    `select date || '|' || time || '|' || fee from appointments where id='${appt.id}'`,
  );
  assert.equal(stored, "2026-12-20|10:00|300.00");
});

test("notes and status still update on a paid appointment", async () => {
  const p = await makePatient();
  const appt = await makeAppointment(p.id);
  seedPaidVisit(appt.id, p.id);

  const notes = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: owner.token,
    body: { notes: "paid in cash, arrived late" },
  });
  assert.equal(notes.status, 200, JSON.stringify(notes.json));
  assert.equal(notes.json.notes, "paid in cash, arrived late");

  const status = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: owner.token,
    body: { status: "completed" },
  });
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.status, "completed");
});

test("changing a fee is owner-level while the appointment is unpaid", async () => {
  const doctor = makeMember("doctor");
  const p = await makePatient();
  const appt = await makeAppointment(p.id);

  const byDoctor = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: tokenFor(doctor),
    body: { fee: 450 },
  });
  assert.equal(byDoctor.status, 403, JSON.stringify(byDoctor.json));
  assert.equal(byDoctor.json.code, "fee_requires_owner");
  assert.equal(
    sql(`select fee from appointments where id='${appt.id}'`),
    "300.00",
  );

  const byOwner = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: owner.token,
    body: { fee: 450 },
  });
  assert.equal(byOwner.status, 200, JSON.stringify(byOwner.json));
  assert.equal(
    sql(`select fee from appointments where id='${appt.id}'`),
    "450.00",
  );
});

test("the patient-level paid flag also locks the schedule when no visit row exists", async () => {
  const assistant = makeMember("assistant");
  const p = await makePatient();
  const appt = await makeAppointment(p.id);
  sql(
    `update patients set active_appointment_id='${appt.id}', payment_status='paid' where id='${p.id}'`,
  );

  const r = await api(apptEndpoint(`/${appt.id}`), {
    method: "PUT",
    token: tokenFor(assistant),
    body: { time: "14:00" },
  });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, "appointment_paid_immutable");
});

test("an appointment that does not belong to the clinic is not found", async () => {
  const r = await api(apptEndpoint("/does-not-exist"), {
    method: "PUT",
    token: owner.token,
    body: { time: "09:00" },
  });
  assert.equal(r.status, 404, JSON.stringify(r.json));
});
