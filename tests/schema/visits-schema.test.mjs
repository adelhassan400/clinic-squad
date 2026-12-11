/**
 * Visits schema tests: constraints, triggers and the migration itself.
 *
 * PR A is structure only, so everything here is direct SQL. No Express server,
 * no HTTP, no service code. The API and concurrency behaviour of the queue gate
 * belongs to the PR that adds it.
 *
 * What is proven here:
 *   - the migration is one transaction and leaves nothing behind when it fails;
 *   - the pre-flight block aborts the migration before creating anything when
 *     existing data would violate a new constraint;
 *   - the migration adopts open legacy visits from stored fields only, and is
 *     safe to run twice;
 *   - only the transition pairs in visit_status_transitions are accepted, and
 *     assigning the current status again is rejected;
 *   - the status/timestamp shapes are enforced;
 *   - a visit, a waiver, a money row and an event cannot name another clinic's
 *     patient, appointment or visit, and a money row cannot pair patient B with
 *     patient A's visit;
 *   - money and waiver rows cannot be deleted, and the event tables are
 *     append-only;
 *   - a queued visit with no paid row and no active waiver cannot commit;
 *   - a visit's time zone and local day are frozen at insert, so a later clinic
 *     zone change cannot move an existing visit to another day;
 *   - the actor rule admits a member, the platform account and a valid support
 *     session, and nothing else.
 *
 * Prerequisites: a throwaway PostgreSQL database with the base schema applied
 * (`drizzle-kit push`, the same as tests/security) and DATABASE_URL pointing at
 * it. Run via `pnpm run test:schema`. Never production data.
 */
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DATABASE_URL = process.env.DATABASE_URL;
const MIGRATION = path.join(repoRoot, "lib/db/migrations/20261205_visits_schema.sql");
// Phase 2 carries the two integrity constraints that need the new code live.
const CONSTRAINTS = path.join(repoRoot, "lib/db/migrations/20261211_visits_schema_constraints.sql");

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL must point at a throwaway PostgreSQL database to run these tests");
}

// These tests create, fill and drop schema objects, so they refuse to run
// anywhere but a local scratch database. A CI or production URL pasted into
// DATABASE_URL stops here instead of touching a real database.
const target = new URL(DATABASE_URL);
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(target.hostname)) {
  throw new Error(
    `refusing to run schema tests against "${target.hostname}": DATABASE_URL must point at a local throwaway database`,
  );
}

function psql(args) {
  try {
    return execFileSync(
      "psql",
      [DATABASE_URL, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", ...args],
      { encoding: "utf8" },
    );
  } catch (error) {
    const stderr = String(error.stderr ?? "");
    const wrapped = new Error(stderr.trim() || String(error.message));
    wrapped.stderr = stderr;
    throw wrapped;
  }
}

/** Run one SQL string; psql wraps it in a single implicit transaction. */
const q = (text) => psql(["-c", text]).trim();

/** Run one SQL string and return its single value as a string. */
const one = (text) => q(text);

function fails(text, pattern, message) {
  let threw = false;
  try {
    q(text);
  } catch (error) {
    threw = true;
    assert.match(String(error.message), pattern, message);
  }
  assert.ok(threw, message ? `${message}: expected this to fail: ${text}` : `expected this to fail: ${text}`);
}

function applyMigration() {
  psql(["--single-transaction", "-f", MIGRATION]);
  psql(["--single-transaction", "-f", CONSTRAINTS]);
}

const OBJECTS = `
  DROP TABLE IF EXISTS financial_events, visit_events, visit_waivers, visits,
                       visit_status_transitions, support_sessions, schema_migrations CASCADE;
  DROP FUNCTION IF EXISTS visit_local_day(text, text) CASCADE;
  DROP FUNCTION IF EXISTS visit_local_day(timestamptz, text) CASCADE;
  DROP FUNCTION IF EXISTS visits_snapshot_day() CASCADE;
  DROP FUNCTION IF EXISTS visits_day_immutable() CASCADE;
  DROP FUNCTION IF EXISTS visits_transition_allowed() CASCADE;
  DROP FUNCTION IF EXISTS visits_doctor_role() CASCADE;
  DROP FUNCTION IF EXISTS assert_support_session_valid(text, text, text, boolean) CASCADE;
  DROP FUNCTION IF EXISTS assert_actor_may_act(text, text, text, text) CASCADE;
  DROP FUNCTION IF EXISTS support_sessions_guard() CASCADE;
  DROP FUNCTION IF EXISTS visits_actor_guard() CASCADE;
  DROP FUNCTION IF EXISTS visit_waivers_actor_guard() CASCADE;
  DROP FUNCTION IF EXISTS financial_events_actor_guard() CASCADE;
  DROP FUNCTION IF EXISTS visit_events_actor_guard() CASCADE;
  DROP FUNCTION IF EXISTS reject_row_change() CASCADE;
  DROP FUNCTION IF EXISTS reject_row_delete() CASCADE;
  DROP FUNCTION IF EXISTS assert_visit_has_condition(text) CASCADE;
  DROP FUNCTION IF EXISTS visit_condition_trigger() CASCADE;
  DROP FUNCTION IF EXISTS visits_condition_trigger() CASCADE;
`;

/**
 * The migration also touches the base tables: it adds two columns, three
 * composite foreign keys and three unique indexes there. Drop those as well,
 * and clear the rows the tests write, so every run starts from the same place
 * and a second run on the same scratch database behaves like the first.
 */
const BASE_OBJECTS = `
  DELETE FROM cash_transactions;
  DELETE FROM appointments;
  DELETE FROM patients;
  ALTER TABLE cash_transactions DROP CONSTRAINT IF EXISTS cash_patient_same_clinic;
  ALTER TABLE cash_transactions DROP CONSTRAINT IF EXISTS cash_visit_same_clinic_patient;
  ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_active_visit_same_patient;
  DROP INDEX IF EXISTS users_clinic_id_id;
  DROP INDEX IF EXISTS patients_clinic_id_id;
  DROP INDEX IF EXISTS appointments_clinic_patient_id;
  ALTER TABLE clinics DROP COLUMN IF EXISTS time_zone CASCADE;
  ALTER TABLE appointments DROP COLUMN IF EXISTS time_zone_at_book CASCADE;
`;

function resetObjects() {
  q(OBJECTS);
  q(BASE_OBJECTS);
  seedFixtures();
}

/** Two clinics, five users, three patients, three appointments. Idempotent. */
function seedFixtures() {
  q(`
    INSERT INTO clinics (id, name, owner_id, status) VALUES
      ('c1', 'Clinic One', 'u-owner1', 'active'),
      ('c2', 'Clinic Two', 'u-owner2', 'active')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO users (id, email, password_hash, name, role, clinic_id, is_blocked) VALUES
      ('u-owner1', 'owner1@test.local', 'x', 'Owner One', 'doctor',      'c1', false),
      ('u-doc1',   'doc1@test.local',   'x', 'Doctor One', 'doctor',     'c1', false),
      ('u-sec1',   'sec1@test.local',   'x', 'Secretary',  'secretary',  'c1', false),
      ('u-owner2', 'owner2@test.local', 'x', 'Owner Two',  'doctor',     'c2', false),
      ('u-super',  'super@test.local',  'x', 'Platform',   'superadmin', 'c2', false)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO patients (id, clinic_id, name, phone, visit_type, status) VALUES
      ('p1', 'c1', 'Patient One', '01000000001', 'New Consultation', 'registered'),
      ('p2', 'c1', 'Patient Two', '01000000002', 'New Consultation', 'registered'),
      ('p3', 'c2', 'Patient Three', '01000000003', 'New Consultation', 'registered')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO appointments (id, clinic_id, patient_id, patient_name, date, time, type) VALUES
      ('a1', 'c1', 'p1', 'Patient One',   '2026-12-05', '10:00', 'New Consultation'),
      ('a2', 'c1', 'p2', 'Patient Two',   '2026-12-05', '10:30', 'New Consultation'),
      ('a3', 'c2', 'p3', 'Patient Three', '2026-12-05', '11:00', 'New Consultation')
    ON CONFLICT (id) DO NOTHING;
  `);
}

/**
 * Insert a visit in a given status with the timestamps that status requires.
 * time_zone_at_open and local_day are left to the insert trigger.
 */
function insertVisit({
  id,
  status = "open",
  clinic = "c1",
  patient = "p1",
  appointment = null,
  openedBy = "u-owner1",
  openedByKind = "member",
  doctor = null,
  session = null,
  source = "api",
}) {
  const ago = (m) => `now() - interval '${m} minutes'`;
  const at = {
    open: [null, null, null, null],
    queued: [ago(50), null, null, null],
    in_progress: [ago(50), ago(40), null, null],
    completed: [ago(50), ago(40), ago(20), ago(20)],
    cancelled: [null, null, null, ago(10)],
  }[status];
  if (!at) throw new Error(`unknown status ${status}`);
  const [queuedAt, startedAt, completedAt, closedAt] = at;
  const cancelledBy = status === "cancelled" ? `'u-owner1'` : "NULL";
  const cancelledByKind = status === "cancelled" ? `'member'` : "NULL";
  const cancelReason = status === "cancelled" ? `'duplicate entry'` : "NULL";
  q(`
    INSERT INTO visits (
      id, clinic_id, patient_id, appointment_id, visit_type, assigned_doctor_id,
      status, opened_at, opened_by, opened_by_kind, queued_at, started_at,
      completed_at, closed_at, cancelled_by, cancelled_by_kind, cancel_reason,
      support_session_id, source
    ) VALUES (
      '${id}', '${clinic}', '${patient}', ${appointment ? `'${appointment}'` : "NULL"},
      'New Consultation', ${doctor ? `'${doctor}'` : "NULL"},
      '${status}', ${ago(60)}, '${openedBy}', '${openedByKind}',
      ${queuedAt}, ${startedAt}, ${completedAt}, ${closedAt},
      ${cancelledBy}, ${cancelledByKind}, ${cancelReason},
      ${session ? `'${session}'` : "NULL"}, '${source}'
    )
  `);
}

before(() => {
  resetObjects();
});

/** A paid ledger row bound to a visit, which is what the queue gate requires. */
function payVisit(visitId, { patient = "p1", clinic = "c1", amount = 100 } = {}) {
  q(`
    INSERT INTO cash_transactions (id, clinic_id, patient_id, visit_id, visit_type, amount, status, shift_date)
    VALUES ('cash-${visitId}', '${clinic}', '${patient}', '${visitId}', 'New Consultation', ${amount}, 'paid', '2026-12-05')
  `);
}

/** Open, pay, then queue: the only way a visit can reach queued. */
function queueVisit(visitId, options = {}) {
  insertVisit({ id: visitId, ...options });
  payVisit(visitId, options);
  q(`UPDATE visits SET status = 'queued', queued_at = now() WHERE id = '${visitId}'`);
}

// ---------------------------------------------------------------------------
// The migration itself
// ---------------------------------------------------------------------------

test("phase 1 alone leaves the two visit foreign keys out, and phase 2 adds them", () => {
  resetObjects();
  psql(["--single-transaction", "-f", MIGRATION]);
  assert.equal(
    one(`SELECT count(*) FROM pg_constraint WHERE conname IN
         ('cash_visit_same_clinic_patient','patients_active_visit_same_patient')`),
    "0",
    "phase 1 must not add the two constraints the previous release violates",
  );
  assert.equal(one("SELECT count(*) FROM schema_migrations"), "1");

  psql(["--single-transaction", "-f", CONSTRAINTS]);
  assert.equal(
    one(`SELECT count(*) FROM pg_constraint WHERE conname IN
         ('cash_visit_same_clinic_patient','patients_active_visit_same_patient')`),
    "2",
    "phase 2 adds both integrity constraints",
  );
  assert.equal(one("SELECT count(*) FROM schema_migrations"), "2");

  psql(["--single-transaction", "-f", CONSTRAINTS]);
  assert.equal(one("SELECT count(*) FROM schema_migrations"), "2", "phase 2 is idempotent");
});

test("phase 2 refuses to run before phase 1", () => {
  resetObjects();
  let failed = false;
  try {
    psql(["--single-transaction", "-f", CONSTRAINTS]);
  } catch (error) {
    failed = true;
    assert.match(String(error.message), /phase 1/);
  }
  assert.ok(failed, "phase 2 must refuse when the visits tables do not exist yet");
});

test("the migration is one transaction: a failure leaves nothing behind", () => {
  resetObjects();
  let failed = false;
  try {
    psql(["--single-transaction", "-f", MIGRATION, "-c", "SELECT 1/0"]);
  } catch (error) {
    failed = true;
    assert.match(String(error.message), /division by zero/);
  }
  assert.ok(failed, "the injected failure must abort the run");
  assert.equal(
    one(`SELECT count(*) FROM pg_class WHERE relname IN
         ('visits','financial_events','visit_waivers','visit_events',
          'support_sessions','visit_status_transitions','schema_migrations')`),
    "0",
  );
  assert.equal(
    one(`SELECT count(*) FROM information_schema.columns
          WHERE table_name = 'clinics' AND column_name = 'time_zone'`),
    "0",
  );
  assert.equal(
    one(`SELECT count(*) FROM information_schema.columns
          WHERE table_name = 'appointments' AND column_name = 'time_zone_at_book'`),
    "0",
  );
  assert.equal(one("SELECT count(*) FROM pg_trigger WHERE tgname = 'visits_transition_guard'"), "0");
});

test("the pre-flight stops the migration before anything is created", () => {
  resetObjects();
  q(`
    INSERT INTO cash_transactions (id, clinic_id, patient_id, visit_type, amount, status, shift_date)
    VALUES ('cash-bad', 'c1', 'p3', 'New Consultation', 0, 'unpaid', '2026-12-05')
  `);
  let failed = false;
  try {
    applyMigration();
  } catch (error) {
    failed = true;
    assert.match(String(error.message), /pre-flight 1\.1/);
  }
  assert.ok(failed, "a cash row with another clinic's patient must stop the migration");
  assert.equal(one("SELECT count(*) FROM pg_class WHERE relname = 'visits'"), "0");
  q("DELETE FROM cash_transactions WHERE id = 'cash-bad'");
});

test("the migration adopts open legacy visits from stored fields and runs twice safely", () => {
  q(`
    UPDATE patients
       SET status = 'waiting', checked_in_at = now() - interval '30 minutes',
           active_visit_id = 'legacy-waiting', assigned_doctor_id = 'u-doc1',
           payment_collected_by = 'u-sec1'
     WHERE id = 'p1';
    UPDATE patients
       SET status = 'in-progress', checked_in_at = now() - interval '90 minutes',
           active_visit_id = 'legacy-inprog'
     WHERE id = 'p2';
    INSERT INTO cash_transactions (id, clinic_id, patient_id, visit_id, visit_type, amount, status, shift_date, collected_by)
    VALUES ('cash-legacy', 'c1', 'p1', 'legacy-waiting', 'New Consultation', 150, 'paid', '2026-12-05', 'u-sec1')
    ON CONFLICT (id) DO NOTHING
  `);

  applyMigration();

  assert.equal(one("SELECT status FROM visits WHERE id = 'legacy-waiting'"), "queued");
  assert.equal(one("SELECT source FROM visits WHERE id = 'legacy-waiting'"), "legacy");
  assert.equal(one("SELECT opened_by FROM visits WHERE id = 'legacy-waiting'"), "u-sec1");
  assert.equal(one("SELECT assigned_doctor_id FROM visits WHERE id = 'legacy-waiting'"), "u-doc1");
  assert.equal(one("SELECT status FROM visits WHERE id = 'legacy-inprog'"), "in_progress");
  assert.equal(
    one("SELECT opened_by FROM visits WHERE id = 'legacy-inprog'"),
    "u-owner1",
    "with no recorded collector the clinic owner is used, and the row is marked legacy",
  );
  assert.equal(
    one("SELECT local_day::text FROM visits WHERE id = 'legacy-waiting'"),
    one("SELECT ((now() - interval '30 minutes') AT TIME ZONE 'Africa/Cairo')::date::text"),
  );
  assert.equal(one("SELECT time_zone_at_open FROM visits WHERE id = 'legacy-waiting'"), "Africa/Cairo");
  assert.equal(one("SELECT count(*) FROM visits"), "2");

  applyMigration();
  assert.equal(one("SELECT count(*) FROM visits"), "2", "a second run adopts nothing new");
  assert.equal(one("SELECT count(*) FROM visit_status_transitions"), "6");
  assert.equal(one("SELECT count(*) FROM schema_migrations"), "2");
});

// ---------------------------------------------------------------------------
// The state machine
// ---------------------------------------------------------------------------

test("only the seeded transition pairs are accepted, and same-status is rejected", () => {
  assert.equal(
    one("SELECT string_agg(from_status || '>' || to_status, ',' ORDER BY from_status, to_status) FROM visit_status_transitions"),
    "in_progress>cancelled,in_progress>completed,open>cancelled,open>queued,queued>in_progress,queued>open",
  );

  // T1 open -> queued, which needs a condition first
  insertVisit({ id: "v-t1" });
  payVisit("v-t1");
  q("UPDATE visits SET status = 'queued', queued_at = now() WHERE id = 'v-t1'");
  assert.equal(one("SELECT status FROM visits WHERE id = 'v-t1'"), "queued");

  // T2 queued -> open
  q("UPDATE visits SET status = 'open', queued_at = NULL WHERE id = 'v-t1'");
  assert.equal(one("SELECT status FROM visits WHERE id = 'v-t1'"), "open");

  // T7 open -> cancelled
  q(`UPDATE visits SET status = 'cancelled', closed_at = now(), cancelled_by = 'u-owner1',
       cancelled_by_kind = 'member', cancel_reason = 'duplicate' WHERE id = 'v-t1'`);
  assert.equal(one("SELECT status FROM visits WHERE id = 'v-t1'"), "cancelled");

  // T4 queued -> in_progress and T5 in_progress -> completed
  queueVisit("v-t45");
  q("UPDATE visits SET status = 'in_progress', started_at = now() WHERE id = 'v-t45'");
  q("UPDATE visits SET status = 'completed', completed_at = now(), closed_at = now() WHERE id = 'v-t45'");
  assert.equal(one("SELECT status FROM visits WHERE id = 'v-t45'"), "completed");

  // T6 in_progress -> cancelled
  insertVisit({ id: "v-t6", status: "in_progress" });
  q(`UPDATE visits SET status = 'cancelled', closed_at = now(), cancelled_by = 'u-owner1',
       cancelled_by_kind = 'member', cancel_reason = 'left' WHERE id = 'v-t6'`);
  assert.equal(one("SELECT status FROM visits WHERE id = 'v-t6'"), "cancelled");

  // Forbidden pairs
  insertVisit({ id: "v-f1" });
  fails("UPDATE visits SET status = 'in_progress', started_at = now() WHERE id = 'v-f1'", /invalid visit transition open -> in_progress/);
  insertVisit({ id: "v-f2" });
  fails(`UPDATE visits SET status = 'completed', completed_at = now(), closed_at = now() WHERE id = 'v-f2'`,
    /invalid visit transition open -> completed/);
  queueVisit("v-f3");
  fails(`UPDATE visits SET status = 'completed', completed_at = now(), closed_at = now() WHERE id = 'v-f3'`,
    /invalid visit transition queued -> completed/);
  fails(`UPDATE visits SET status = 'cancelled', closed_at = now(), cancelled_by = 'u-owner1',
           cancelled_by_kind = 'member', cancel_reason = 'x' WHERE id = 'v-f3'`,
    /invalid visit transition queued -> cancelled/);
  fails("UPDATE visits SET status = 'open' WHERE id = 'v-t45'", /invalid visit transition completed -> open/);
  fails("UPDATE visits SET status = 'open' WHERE id = 'v-t1'", /invalid visit transition cancelled -> open/);

  // Same status, with and without another field
  fails("UPDATE visits SET status = status WHERE id = 'v-f1'", /status unchanged/);
  fails("UPDATE visits SET status = 'open', visit_type = 'Follow Up' WHERE id = 'v-f1'", /status unchanged/);
  // An update that does not mention status still works
  q("UPDATE visits SET visit_type = 'Follow Up' WHERE id = 'v-f1'");
  assert.equal(one("SELECT visit_type FROM visits WHERE id = 'v-f1'"), "Follow Up");
});

test("the status and timestamp shapes are enforced", () => {
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, time_zone_at_open, local_day, queued_at)
         VALUES ('v-shape1', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'Africa/Cairo', current_date, now())`,
    /visits_open_shape/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, time_zone_at_open, local_day)
         VALUES ('v-shape2', 'c1', 'p1', 'New Consultation', 'queued', 'u-owner1', 'Africa/Cairo', current_date)`,
    /visits_queued_shape/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, time_zone_at_open, local_day, queued_at, started_at)
         VALUES ('v-shape3', 'c1', 'p1', 'New Consultation', 'completed', 'u-owner1', 'Africa/Cairo', current_date, now(), now())`,
    /visits_completed_shape/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, time_zone_at_open, local_day, closed_at)
         VALUES ('v-shape4', 'c1', 'p1', 'New Consultation', 'cancelled', 'u-owner1', 'Africa/Cairo', current_date, now())`,
    /visits_cancelled_shape/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, time_zone_at_open, local_day)
         VALUES ('v-shape5', 'c1', 'p1', 'New Consultation', 'paid', 'u-owner1', 'Africa/Cairo', current_date)`,
    /visits_status_known/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, time_zone_at_open, local_day, queued_at)
         VALUES ('v-shape6', 'c1', 'p1', 'New Consultation', 'queued', 'u-owner1', 'Africa/Cairo', current_date,
                 now() - interval '2 hours')`,
    /visits_time_order/);
});

// ---------------------------------------------------------------------------
// Cross-clinic keys, and patient with visit
// ---------------------------------------------------------------------------

test("a visit cannot name another clinic's patient, appointment or doctor", () => {
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by)
         VALUES ('v-x1', 'c1', 'p3', 'New Consultation', 'open', 'u-owner1')`,
    /visits_patient_same_clinic/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, appointment_id, visit_type, status, opened_by)
         VALUES ('v-x2', 'c1', 'p1', 'a3', 'New Consultation', 'open', 'u-owner1')`,
    /visits_appointment_same_clinic_patient/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, appointment_id, visit_type, status, opened_by)
         VALUES ('v-x3', 'c1', 'p1', 'a2', 'New Consultation', 'open', 'u-owner1')`,
    /visits_appointment_same_clinic_patient/,
    "an appointment of another patient in the same clinic is rejected");
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, assigned_doctor_id)
         VALUES ('v-x4', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'u-owner2')`,
    /visits_doctor_same_clinic/);
  insertVisit({ id: "v-x5", appointment: "a1" });
  assert.equal(one("SELECT appointment_id FROM visits WHERE id = 'v-x5'"), "a1");
});

test("a money row, a waiver and an event cannot name another clinic's patient or visit", () => {
  fails(`INSERT INTO cash_transactions (id, clinic_id, patient_id, visit_type, amount, status, shift_date)
         VALUES ('cash-x1', 'c1', 'p3', 'New Consultation', 0, 'unpaid', '2026-12-05')`,
    /cash_patient_same_clinic/);

  insertVisit({ id: "v-y1", patient: "p1" });
  fails(`INSERT INTO visit_waivers (id, clinic_id, patient_id, visit_id, reason, waived_by)
         VALUES ('w-x1', 'c1', 'p2', 'v-y1', 'charity', 'u-owner1')`,
    /waiver_visit_same_clinic_patient/);
  fails(`INSERT INTO visit_waivers (id, clinic_id, patient_id, visit_id, reason, waived_by)
         VALUES ('w-x2', 'c2', 'p1', 'v-y1', 'charity', 'u-owner2')`,
    /waiver_patient_same_clinic|waiver_visit_same_clinic_patient/,
    "a waiver in another clinic is refused by the cross-clinic key, whatever else it names");

  fails(`INSERT INTO financial_events (id, clinic_id, scope, patient_id, visit_id, action, actor_id, actor_kind, actor_clinic_id)
         VALUES ('e-x1', 'c1', 'visit', 'p2', 'v-y1', 'payment.recorded', 'u-owner1', 'member', 'c1')`,
    /event_visit_same_clinic_patient/);

  fails(`INSERT INTO visit_events (id, clinic_id, visit_id, event_type)
         VALUES ('ve-x1', 'c2', 'v-y1', 'visit.queued')`,
    /visit_events_visit_same_clinic/);

  // The matching pair is accepted
  q(`INSERT INTO visit_waivers (id, clinic_id, patient_id, visit_id, reason, waived_by)
     VALUES ('w-ok', 'c1', 'p1', 'v-y1', 'charity case', 'u-owner1')`);
  assert.equal(one("SELECT count(*) FROM visit_waivers WHERE id = 'w-ok'"), "1");
});

test("a money row cannot pair patient B with patient A's visit, in either direction", () => {
  insertVisit({ id: "v-z1", patient: "p1" });
  fails(`INSERT INTO cash_transactions (id, clinic_id, patient_id, visit_id, visit_type, amount, status, shift_date)
         VALUES ('cash-z1', 'c1', 'p2', 'v-z1', 'New Consultation', 100, 'paid', '2026-12-05')`,
    /cash_visit_same_clinic_patient/);

  payVisit("v-z1", { patient: "p1" });
  fails("UPDATE visits SET patient_id = 'p2' WHERE id = 'v-z1'",
    /cash_visit_same_clinic_patient/,
    "the visit cannot move to another patient while a money row still points at the pair");
  fails("UPDATE cash_transactions SET patient_id = 'p2' WHERE id = 'cash-v-z1'",
    /cash_visit_same_clinic_patient/);

  // The same visit may still be read and updated on other columns
  q("UPDATE visits SET visit_type = 'Follow Up' WHERE id = 'v-z1'");
  assert.equal(one("SELECT visit_type FROM visits WHERE id = 'v-z1'"), "Follow Up");

  // The patient's active pointer cannot point at another patient's visit
  fails("UPDATE patients SET active_visit_id = 'v-z1' WHERE id = 'p2'",
    /patients_active_visit_same_patient/);
  q("UPDATE patients SET active_visit_id = 'v-z1' WHERE id = 'p1'");
  assert.equal(one("SELECT active_visit_id FROM patients WHERE id = 'p1'"), "v-z1");
  q("UPDATE patients SET active_visit_id = NULL WHERE id = 'p1'");
});

// ---------------------------------------------------------------------------
// Deletion and append-only
// ---------------------------------------------------------------------------

test("money and waiver rows cannot be deleted, and the event tables are append-only", () => {
  fails("DELETE FROM cash_transactions WHERE id = 'cash-v-z1'", /cannot be deleted/);
  fails("DELETE FROM visit_waivers WHERE id = 'w-ok'", /cannot be deleted/);

  q(`INSERT INTO visit_events (id, clinic_id, visit_id, event_type, actor_id, actor_kind)
     VALUES ('ve-ok', 'c1', 'v-z1', 'visit.opened', 'u-owner1', 'member')`);
  fails("UPDATE visit_events SET event_type = 'visit.cancelled' WHERE id = 've-ok'", /append-only/);
  fails("DELETE FROM visit_events WHERE id = 've-ok'", /append-only/);

  q(`INSERT INTO financial_events (id, clinic_id, scope, patient_id, visit_id, action, amount, actor_id, actor_kind, actor_clinic_id)
     VALUES ('e-ok', 'c1', 'visit', 'p1', 'v-z1', 'payment.recorded', 100, 'u-owner1', 'member', 'c1')`);
  fails("UPDATE financial_events SET amount = 1 WHERE id = 'e-ok'", /append-only/);
  fails("DELETE FROM financial_events WHERE id = 'e-ok'", /append-only/);
});

// ---------------------------------------------------------------------------
// The time zone snapshot
// ---------------------------------------------------------------------------

test("a visit keeps the zone it was opened in, whatever the clinic does afterwards", () => {
  insertVisit({ id: "v-tz1", clinic: "c1" });
  assert.equal(one("SELECT time_zone_at_open FROM visits WHERE id = 'v-tz1'"), "Africa/Cairo");
  assert.equal(
    one("SELECT local_day::text FROM visits WHERE id = 'v-tz1'"),
    one("SELECT (now() AT TIME ZONE 'Africa/Cairo')::date::text"),
  );

  const before = one("SELECT time_zone_at_open || '|' || local_day::text || '|' || opened_at::text FROM visits WHERE id = 'v-tz1'");
  q("UPDATE clinics SET time_zone = 'Asia/Riyadh' WHERE id = 'c1'");
  assert.equal(
    one("SELECT time_zone_at_open || '|' || local_day::text || '|' || opened_at::text FROM visits WHERE id = 'v-tz1'"),
    before,
    "a clinic zone change touches no existing visit",
  );
  assert.equal(
    one("SELECT (visit_local_day(now(), time_zone_at_open) = local_day)::text FROM visits WHERE id = 'v-tz1'"),
    "true",
    "validity of the visit is still computed in its own zone, so the change cannot invalidate it",
  );

  // A visit opened after the change takes the new zone.
  insertVisit({ id: "v-tz2", clinic: "c1" });
  assert.equal(one("SELECT time_zone_at_open FROM visits WHERE id = 'v-tz2'"), "Asia/Riyadh");

  // The snapshot itself is immutable.
  fails("UPDATE visits SET time_zone_at_open = 'UTC' WHERE id = 'v-tz1'", /immutable/);
  fails("UPDATE visits SET local_day = local_day + 1 WHERE id = 'v-tz1'", /immutable/);
  fails("UPDATE visits SET opened_at = now() WHERE id = 'v-tz1'", /immutable/);

  q("UPDATE clinics SET time_zone = 'Africa/Cairo' WHERE id = 'c1'");
});

// ---------------------------------------------------------------------------
// The queue condition invariant
// ---------------------------------------------------------------------------

test("a queued visit with no condition cannot commit, and losing it later cannot either", () => {
  insertVisit({ id: "v-q1" });
  fails("UPDATE visits SET status = 'queued', queued_at = now() WHERE id = 'v-q1'",
    /queued without a condition/,
    "queueing without money or a waiver is refused at commit");

  queueVisit("v-q2");
  fails("UPDATE cash_transactions SET status = 'unpaid' WHERE visit_id = 'v-q2'",
    /queued without a condition/,
    "voiding the only payment of a queued visit is refused at commit");

  insertVisit({ id: "v-q3" });
  q(`INSERT INTO visit_waivers (id, clinic_id, patient_id, visit_id, reason, waived_by)
     VALUES ('w-q3', 'c1', 'p1', 'v-q3', 'charity case', 'u-owner1')`);
  q("UPDATE visits SET status = 'queued', queued_at = now() WHERE id = 'v-q3'");
  assert.equal(one("SELECT status FROM visits WHERE id = 'v-q3'"), "queued");
  fails(`UPDATE visit_waivers SET revoked_at = now(), revoked_by = 'u-owner1',
           revoked_by_kind = 'member', revoke_reason = 'mistake' WHERE id = 'w-q3'`,
    /queued without a condition/,
    "revoking the only waiver of a queued visit is refused at commit");

  // Void and return in one transaction is the supported path.
  q("BEGIN; UPDATE cash_transactions SET status = 'unpaid' WHERE visit_id = 'v-q2'; UPDATE visits SET status = 'open', queued_at = NULL WHERE id = 'v-q2'; COMMIT");
  assert.equal(one("SELECT status FROM visits WHERE id = 'v-q2'"), "open");
});

// ---------------------------------------------------------------------------
// Actors: member, platform account, support session
// ---------------------------------------------------------------------------

test("the actor rule admits a member, the platform account and a valid session, and nothing else", () => {
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, opened_by_kind)
         VALUES ('v-a1', 'c1', 'p1', 'New Consultation', 'open', 'u-owner2', 'member')`,
    /is not a member of clinic/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, opened_by_kind)
         VALUES ('v-a2', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'platform_direct')`,
    /is not a platform account/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, opened_by_kind)
         VALUES ('v-a3', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'support_session')`,
    /needs a session id/);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, opened_by_kind, support_session_id)
         VALUES ('v-a4', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'member', 'no-such-session')`,
    /member cannot carry a support session/);

  // The platform account may act directly.
  insertVisit({ id: "v-a5", openedBy: "u-super", openedByKind: "platform_direct" });
  assert.equal(one("SELECT opened_by_kind FROM visits WHERE id = 'v-a5'"), "platform_direct");

  // A valid escalated session may act as the clinic owner.
  q(`INSERT INTO support_sessions (id, clinic_id, superadmin_id, subject_user_id, started_at, expires_at, escalated_at, escalation_reason)
     VALUES ('s-ok', 'c1', 'u-super', 'u-owner1', now() - interval '5 minutes', now() + interval '25 minutes',
             now() - interval '4 minutes', 'fixing a data problem')`);
  insertVisit({ id: "v-a6", openedBy: "u-owner1", openedByKind: "support_session", session: "s-ok" });
  assert.equal(one("SELECT support_session_id FROM visits WHERE id = 'v-a6'"), "s-ok");

  // The event derives both the actor's clinic and the platform account behind it.
  q(`INSERT INTO financial_events (id, clinic_id, scope, patient_id, visit_id, action, amount, actor_id, actor_kind, actor_clinic_id, support_session_id)
     VALUES ('e-a6', 'c1', 'visit', 'p1', 'v-a6', 'payment.recorded', 100, 'u-owner1', 'support_session', 'c1', 's-ok')`);
  assert.equal(one("SELECT actor_clinic_id FROM financial_events WHERE id = 'e-a6'"), "c1");
  assert.equal(one("SELECT support_session_by FROM financial_events WHERE id = 'e-a6'"), "u-super");
});

test("a support session cannot outlive 60 minutes, act as a non-owner, or be rewritten", () => {
  fails(`INSERT INTO support_sessions (id, clinic_id, superadmin_id, subject_user_id, started_at, expires_at)
         VALUES ('s-long', 'c1', 'u-super', 'u-owner1', now(), now() + interval '120 minutes')`,
    /more than 60 minutes/);
  fails(`INSERT INTO support_sessions (id, clinic_id, superadmin_id, subject_user_id, started_at, expires_at)
         VALUES ('s-doc', 'c1', 'u-super', 'u-doc1', now(), now() + interval '30 minutes')`,
    /may only act as the clinic owner/);
  fails(`INSERT INTO support_sessions (id, clinic_id, superadmin_id, subject_user_id, started_at, expires_at)
         VALUES ('s-notadmin', 'c1', 'u-owner1', 'u-owner1', now(), now() + interval '30 minutes')`,
    /needs an active platform account/);

  // Read-only, ended and expired sessions cannot write.
  q(`INSERT INTO support_sessions (id, clinic_id, superadmin_id, subject_user_id, started_at, expires_at)
     VALUES ('s-readonly', 'c1', 'u-super', 'u-owner1', now() - interval '5 minutes', now() + interval '25 minutes')`);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, opened_by_kind, support_session_id)
         VALUES ('v-s1', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'support_session', 's-readonly')`,
    /read-only/);

  q(`INSERT INTO support_sessions (id, clinic_id, superadmin_id, subject_user_id, started_at, expires_at, ended_at, ended_reason)
     VALUES ('s-ended', 'c1', 'u-super', 'u-owner1', now() - interval '10 minutes', now() + interval '20 minutes',
             now() - interval '1 minute', 'customer closed the call')`);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, opened_by_kind, support_session_id)
         VALUES ('v-s2', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'support_session', 's-ended')`,
    /ended at/);

  q(`INSERT INTO support_sessions (id, clinic_id, superadmin_id, subject_user_id, started_at, expires_at, escalated_at, escalation_reason)
     VALUES ('s-expired', 'c1', 'u-super', 'u-owner1', now() - interval '90 minutes', now() - interval '30 minutes',
             now() - interval '80 minutes', 'fixing a data problem')`);
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, opened_by_kind, support_session_id)
         VALUES ('v-s3', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'support_session', 's-expired')`,
    /expired at/);

  // Escalation is one-way and ending cannot be repeated.
  fails("UPDATE support_sessions SET escalation_reason = 'another reason' WHERE id = 's-ok'",
    /escalation cannot be changed/);
  fails("UPDATE support_sessions SET ended_at = now(), ended_reason = 'done' WHERE id = 's-ended'",
    /already ended/);
});

test("a visit's doctor must be a clinician", () => {
  fails(`INSERT INTO visits (id, clinic_id, patient_id, visit_type, status, opened_by, assigned_doctor_id)
         VALUES ('v-d1', 'c1', 'p1', 'New Consultation', 'open', 'u-owner1', 'u-sec1')`,
    /is not a clinician/);
  insertVisit({ id: "v-d2", doctor: "u-doc1" });
  assert.equal(one("SELECT assigned_doctor_id FROM visits WHERE id = 'v-d2'"), "u-doc1");
});

test("constraints that touch legacy rows are NOT VALID; the new ones are validated", () => {
  assert.equal(
    one(`SELECT string_agg(conname || ':' || convalidated, ',' ORDER BY conname)
           FROM pg_constraint
          WHERE conname IN ('cash_patient_same_clinic','cash_visit_same_clinic_patient',
                            'patients_active_visit_same_patient','visits_patient_same_clinic')`),
    "cash_patient_same_clinic:false,cash_visit_same_clinic_patient:false,patients_active_visit_same_patient:false,visits_patient_same_clinic:true",
  );
});
