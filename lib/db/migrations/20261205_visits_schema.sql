-- Visits schema, constraints and triggers (PR A: structure only).
--
-- Additive only. No existing row is rewritten, no service or endpoint changes.
-- Apply as ONE transaction, never statement by statement:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
--        -f lib/db/migrations/20261205_visits_schema.sql
--
-- Any failure rolls back every object created here; the database is left exactly
-- as it was. The pre-flight block below aborts before anything is created when
-- existing data would violate a new constraint. Nothing here fixes data.
--
-- After this migration is applied, drizzle-kit push must not be run against that
-- database: push cannot express NOT VALID, DEFERRABLE, trigger functions or the
-- adoption insert, and would drift the schema away from this file.

-- ---------------------------------------------------------------------------
-- 1. Pre-flight. Read-only. Any violation aborts the whole migration.
-- ---------------------------------------------------------------------------
DO $$
DECLARE n int;
BEGIN
  IF to_regclass('public.patients') IS NULL
     OR to_regclass('public.cash_transactions') IS NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.clinics') IS NULL
     OR to_regclass('public.appointments') IS NULL THEN
    RAISE EXCEPTION 'pre-flight 0: base schema is missing (patients, cash_transactions, users, clinics, appointments)';
  END IF;

  SELECT count(*) INTO n
    FROM cash_transactions c JOIN patients p ON p.id = c.patient_id
   WHERE p.clinic_id <> c.clinic_id;
  IF n > 0 THEN
    RAISE EXCEPTION 'pre-flight 1.1: % cash rows with a patient from another clinic', n;
  END IF;

  SELECT count(*) INTO n
    FROM cash_transactions c
   WHERE NOT EXISTS (SELECT 1 FROM patients p WHERE p.id = c.patient_id);
  IF n > 0 THEN
    RAISE EXCEPTION 'pre-flight 1.2: % cash rows with no patient', n;
  END IF;

  SELECT count(*) INTO n FROM (
    SELECT active_visit_id FROM patients
     WHERE active_visit_id IS NOT NULL
     GROUP BY 1 HAVING count(*) > 1
  ) d;
  IF n > 0 THEN
    RAISE EXCEPTION 'pre-flight 1.3: % visit ids claimed by more than one patient', n;
  END IF;

  SELECT count(*) INTO n
    FROM patients p JOIN clinics c ON c.id = p.clinic_id
   WHERE p.active_visit_id IS NOT NULL
     AND p.status IN ('waiting','in-progress')
     AND (coalesce(p.checked_in_at, p.created_at) IS NULL OR c.owner_id IS NULL);
  IF n > 0 THEN
    RAISE EXCEPTION 'pre-flight 1.4: % open visits with no timestamp or no clinic owner', n;
  END IF;

  SELECT count(*) INTO n
    FROM patients p JOIN appointments a ON a.id = p.active_appointment_id
   WHERE p.active_visit_id IS NOT NULL
     AND p.status IN ('waiting','in-progress')
     AND (a.patient_id <> p.id OR a.clinic_id <> p.clinic_id);
  IF n > 0 THEN
    RAISE EXCEPTION 'pre-flight 1.5: % open visits whose appointment disagrees', n;
  END IF;

  SELECT count(*) INTO n
    FROM patients p JOIN users u ON u.id = p.assigned_doctor_id
   WHERE p.active_visit_id IS NOT NULL
     AND p.status IN ('waiting','in-progress')
     AND (u.clinic_id <> p.clinic_id OR u.role NOT IN ('admin','doctor') OR u.is_blocked);
  IF n > 0 THEN
    RAISE EXCEPTION 'pre-flight 1.6: % open visits whose doctor is not an active clinician', n;
  END IF;

  SELECT count(*) INTO n
    FROM patients p JOIN users u ON u.id = p.payment_collected_by
   WHERE p.active_visit_id IS NOT NULL
     AND p.status IN ('waiting','in-progress')
     AND u.clinic_id <> p.clinic_id;
  IF n > 0 THEN
    RAISE EXCEPTION 'pre-flight 1.7: % open visits with a collector from another clinic', n;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Bookkeeping table for this and later migrations.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 3. Support sessions. The session row is what can be ended, expired and
-- audited; tokens carry its id and every validation reads this row. It lives
-- here because the actor triggers below reference it. Populating it is a
-- separate change.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS support_sessions (
  id                 text PRIMARY KEY,
  clinic_id          text NOT NULL,
  superadmin_id      text NOT NULL,
  subject_user_id    text NOT NULL,
  started_at         timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  escalated_at       timestamptz,
  escalation_reason  text,
  ended_at           timestamptz,
  ended_reason       text,
  last_seen_at       timestamptz,
  CONSTRAINT support_sessions_window CHECK (expires_at > started_at),
  CONSTRAINT support_sessions_end_order CHECK (ended_at IS NULL OR ended_at >= started_at),
  CONSTRAINT support_sessions_escalation_pair CHECK ((escalated_at IS NULL) = (escalation_reason IS NULL)),
  CONSTRAINT support_sessions_reason_length CHECK (escalation_reason IS NULL OR length(escalation_reason) >= 5),
  CONSTRAINT support_sessions_end_pair CHECK (ended_at IS NULL OR ended_reason IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS support_sessions_open ON support_sessions (clinic_id) WHERE ended_at IS NULL;

-- ---------------------------------------------------------------------------
-- 4. New columns on existing tables. Defaults only; no row is rewritten.
-- ---------------------------------------------------------------------------
ALTER TABLE clinics      ADD COLUMN IF NOT EXISTS time_zone text NOT NULL DEFAULT 'Africa/Cairo';
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS time_zone_at_book text NOT NULL DEFAULT 'Africa/Cairo';

-- ---------------------------------------------------------------------------
-- 5. Tables.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS visit_status_transitions (
  from_status text NOT NULL,
  to_status   text NOT NULL,
  PRIMARY KEY (from_status, to_status)
);

CREATE TABLE IF NOT EXISTS visits (
  id                 text PRIMARY KEY,
  clinic_id          text NOT NULL,
  patient_id         text NOT NULL,
  appointment_id     text,
  visit_type         text NOT NULL,
  assigned_doctor_id text,
  status             text NOT NULL,
  opened_at          timestamptz NOT NULL DEFAULT now(),
  opened_by          text NOT NULL,
  opened_by_kind     text NOT NULL DEFAULT 'member',
  time_zone_at_open  text NOT NULL,
  local_day          date NOT NULL,
  queued_at          timestamptz,
  started_at         timestamptz,
  completed_at       timestamptz,
  closed_at          timestamptz,
  cancelled_by       text,
  cancelled_by_kind  text,
  cancel_reason      text,
  support_session_id text,
  source             text NOT NULL DEFAULT 'api',
  CONSTRAINT visits_status_known CHECK (status IN ('open','queued','in_progress','completed','cancelled')),
  CONSTRAINT visits_source_known CHECK (source IN ('api','legacy')),
  CONSTRAINT visits_open_shape CHECK (
    status <> 'open' OR (queued_at IS NULL AND started_at IS NULL AND completed_at IS NULL AND closed_at IS NULL)),
  CONSTRAINT visits_queued_shape CHECK (
    status <> 'queued' OR (queued_at IS NOT NULL AND started_at IS NULL AND completed_at IS NULL AND closed_at IS NULL)),
  CONSTRAINT visits_in_progress_shape CHECK (
    status <> 'in_progress' OR (started_at IS NOT NULL AND completed_at IS NULL AND closed_at IS NULL)),
  CONSTRAINT visits_completed_shape CHECK (
    status <> 'completed' OR (queued_at IS NOT NULL AND started_at IS NOT NULL
                              AND completed_at IS NOT NULL AND closed_at IS NOT NULL)),
  CONSTRAINT visits_cancelled_shape CHECK (
    status <> 'cancelled' OR (closed_at IS NOT NULL AND cancelled_by IS NOT NULL AND cancel_reason IS NOT NULL)),
  CONSTRAINT visits_time_order CHECK (
    (queued_at    IS NULL OR queued_at    >= opened_at)
    AND (started_at   IS NULL OR started_at   >= coalesce(queued_at, opened_at))
    AND (completed_at IS NULL OR completed_at >= coalesce(started_at, queued_at, opened_at))
    AND (closed_at    IS NULL OR closed_at    >= coalesce(completed_at, started_at, queued_at, opened_at)))
);

CREATE TABLE IF NOT EXISTS visit_waivers (
  id                 text PRIMARY KEY,
  clinic_id          text NOT NULL,
  patient_id         text NOT NULL,
  visit_id           text NOT NULL,
  reason             text NOT NULL,
  waived_by          text NOT NULL,
  waived_by_kind     text NOT NULL DEFAULT 'member',
  support_session_id text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  revoked_at         timestamptz,
  revoked_by         text,
  revoked_by_kind    text,
  revoke_reason      text,
  CONSTRAINT visit_waivers_reason_length CHECK (length(reason) >= 3),
  CONSTRAINT visit_waivers_revoke_pair CHECK (
    (revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL)
    OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revoke_reason IS NOT NULL)),
  CONSTRAINT visit_waivers_revoke_order CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);

CREATE TABLE IF NOT EXISTS financial_events (
  id                 text PRIMARY KEY,
  clinic_id          text NOT NULL,
  scope              text NOT NULL,
  patient_id         text,
  visit_id           text,
  action             text NOT NULL,
  amount             numeric(10,2),
  reason             text,
  shift_date         date,
  actor_id           text NOT NULL,
  actor_kind         text NOT NULL,
  actor_clinic_id    text NOT NULL,
  support_session_id text,
  support_session_by text,
  details            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT financial_events_scope_known CHECK (scope IN ('visit','clinic')),
  CONSTRAINT financial_events_scope_shape CHECK (
       (scope = 'visit'  AND visit_id IS NOT NULL AND patient_id IS NOT NULL)
    OR (scope = 'clinic' AND visit_id IS NULL)),
  CONSTRAINT financial_events_actor_kind_known CHECK (
    actor_kind IN ('member','platform_direct','support_session')),
  CONSTRAINT financial_events_amount_non_negative CHECK (amount IS NULL OR amount >= 0)
);

CREATE TABLE IF NOT EXISTS visit_events (
  id                 text PRIMARY KEY,
  clinic_id          text NOT NULL,
  visit_id           text NOT NULL,
  event_type         text NOT NULL,
  actor_id           text,
  actor_kind         text,
  support_session_id text,
  details            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT visit_events_actor_kind_known CHECK (
    actor_kind IS NULL OR actor_kind IN ('member','platform_direct','support_session'))
);

-- ---------------------------------------------------------------------------
-- 6. Unique keys the composite foreign keys need.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS users_clinic_id_id             ON users (clinic_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS patients_clinic_id_id          ON patients (clinic_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS visits_clinic_id_id            ON visits (clinic_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS visits_clinic_patient_id       ON visits (clinic_id, patient_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS appointments_clinic_patient_id ON appointments (clinic_id, patient_id, id);
CREATE INDEX IF NOT EXISTS visits_clinic_status_local_day        ON visits (clinic_id, status, local_day);

-- ---------------------------------------------------------------------------
-- 7. Adoption of open legacy visits. Only stored fields, only open visits.
-- A missing field aborted in the pre-flight; nothing is invented here.
-- ---------------------------------------------------------------------------
INSERT INTO visits (
  id, clinic_id, patient_id, appointment_id, visit_type, assigned_doctor_id,
  status, opened_at, opened_by, opened_by_kind, time_zone_at_open, local_day,
  queued_at, started_at, source
)
SELECT
  p.active_visit_id,
  p.clinic_id,
  p.id,
  p.active_appointment_id,
  coalesce(p.visit_type, 'New Consultation'),
  p.assigned_doctor_id,
  CASE p.status WHEN 'waiting' THEN 'queued' WHEN 'in-progress' THEN 'in_progress' ELSE 'open' END,
  coalesce(p.checked_in_at, p.created_at),
  coalesce(p.payment_collected_by, c.owner_id),
  'member',
  c.time_zone,
  (coalesce(p.checked_in_at, p.created_at) AT TIME ZONE c.time_zone)::date,
  CASE WHEN p.status = 'waiting'      THEN coalesce(p.checked_in_at, p.created_at) END,
  CASE WHEN p.status = 'in-progress'  THEN coalesce(p.checked_in_at, p.created_at) END,
  'legacy'
FROM patients p
JOIN clinics c ON c.id = p.clinic_id
WHERE p.active_visit_id IS NOT NULL
  AND p.status IN ('waiting','in-progress')
  AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.id = p.active_visit_id);

-- ---------------------------------------------------------------------------
-- 8. Constraints. New tables are validated; tables that carry legacy rows get
-- NOT VALID, so every new insert and update is checked while pre-existing rows
-- are tolerated until they are adopted or retired.
-- ---------------------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('visits','visits_patient_same_clinic',
        'FOREIGN KEY (clinic_id, patient_id) REFERENCES patients (clinic_id, id)'),
      ('visits','visits_appointment_same_clinic_patient',
        'FOREIGN KEY (clinic_id, patient_id, appointment_id) REFERENCES appointments (clinic_id, patient_id, id)'),
      ('visits','visits_doctor_same_clinic',
        'FOREIGN KEY (clinic_id, assigned_doctor_id) REFERENCES users (clinic_id, id)'),
      ('visit_waivers','waiver_patient_same_clinic',
        'FOREIGN KEY (clinic_id, patient_id) REFERENCES patients (clinic_id, id)'),
      ('visit_waivers','waiver_visit_same_clinic_patient',
        'FOREIGN KEY (clinic_id, patient_id, visit_id) REFERENCES visits (clinic_id, patient_id, id)'),
      ('financial_events','event_patient_same_clinic',
        'FOREIGN KEY (clinic_id, patient_id) REFERENCES patients (clinic_id, id)'),
      ('financial_events','event_visit_same_clinic_patient',
        'FOREIGN KEY (clinic_id, patient_id, visit_id) REFERENCES visits (clinic_id, patient_id, id)'),
      ('visit_events','visit_events_visit_same_clinic',
        'FOREIGN KEY (clinic_id, visit_id) REFERENCES visits (clinic_id, id)')
    ) AS t(tbl, name, def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c WHERE c.conname = r.name AND c.conrelid = r.tbl::regclass
    ) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I %s', r.tbl, r.name, r.def);
    END IF;
  END LOOP;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'cash_patient_same_clinic'
       AND conrelid = 'cash_transactions'::regclass
  ) THEN
    ALTER TABLE cash_transactions
      ADD CONSTRAINT cash_patient_same_clinic
      FOREIGN KEY (clinic_id, patient_id) REFERENCES patients (clinic_id, id) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'cash_visit_same_clinic_patient'
       AND conrelid = 'cash_transactions'::regclass
  ) THEN
    ALTER TABLE cash_transactions
      ADD CONSTRAINT cash_visit_same_clinic_patient
      FOREIGN KEY (clinic_id, patient_id, visit_id)
      REFERENCES visits (clinic_id, patient_id, id) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'patients_active_visit_same_patient'
       AND conrelid = 'patients'::regclass
  ) THEN
    ALTER TABLE patients
      ADD CONSTRAINT patients_active_visit_same_patient
      FOREIGN KEY (clinic_id, id, active_visit_id)
      REFERENCES visits (clinic_id, patient_id, id)
      DEFERRABLE INITIALLY DEFERRED NOT VALID;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 9. Transition matrix. T1..T7; T3 shares the queued->open pair with T2
-- because the pair is what the table records, not the endpoint that caused it.
-- ---------------------------------------------------------------------------
INSERT INTO visit_status_transitions (from_status, to_status) VALUES
  ('open',        'queued'),       -- T1
  ('queued',      'open'),         -- T2 and T3
  ('queued',      'in_progress'),  -- T4
  ('in_progress', 'completed'),    -- T5
  ('in_progress', 'cancelled'),    -- T6
  ('open',        'cancelled')     -- T7
ON CONFLICT (from_status, to_status) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 10. Functions and triggers.
-- ---------------------------------------------------------------------------

-- The local day of an instant in a named zone. Used for visit validity and for
-- the money day, always with the visit's own zone.
CREATE OR REPLACE FUNCTION visit_local_day(p_ts timestamptz, p_zone text)
RETURNS date AS $$
  SELECT (p_ts AT TIME ZONE p_zone)::date
$$ LANGUAGE sql STABLE;

-- A visit takes its zone and its local day once, at insert, from the clinic.
CREATE OR REPLACE FUNCTION visits_snapshot_day() RETURNS trigger AS $$
BEGIN
  IF NEW.time_zone_at_open IS NULL THEN
    SELECT time_zone INTO NEW.time_zone_at_open FROM clinics WHERE id = NEW.clinic_id;
  END IF;
  NEW.local_day := visit_local_day(NEW.opened_at, NEW.time_zone_at_open);
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS visits_snapshot_day ON visits;
CREATE TRIGGER visits_snapshot_day BEFORE INSERT ON visits
FOR EACH ROW EXECUTE FUNCTION visits_snapshot_day();

-- The snapshot never moves, so a later clinic zone change cannot shift an
-- existing visit to another day.
CREATE OR REPLACE FUNCTION visits_day_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.time_zone_at_open IS DISTINCT FROM OLD.time_zone_at_open
     OR NEW.local_day IS DISTINCT FROM OLD.local_day
     OR NEW.opened_at  IS DISTINCT FROM OLD.opened_at THEN
    RAISE EXCEPTION 'visit time zone, local day and opened_at are immutable'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS visits_day_immutable ON visits;
CREATE TRIGGER visits_day_immutable BEFORE UPDATE ON visits
FOR EACH ROW EXECUTE FUNCTION visits_day_immutable();

-- Only the pairs in visit_status_transitions are allowed, and assigning the
-- current status again is rejected too.
CREATE OR REPLACE FUNCTION visits_transition_allowed() RETURNS trigger AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RAISE EXCEPTION 'invalid visit transition % -> % (status unchanged)', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM visit_status_transitions t
     WHERE t.from_status = OLD.status AND t.to_status = NEW.status
  ) THEN
    RAISE EXCEPTION 'invalid visit transition % -> %', OLD.status, NEW.status
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS visits_transition_guard ON visits;
CREATE TRIGGER visits_transition_guard BEFORE UPDATE OF status ON visits
FOR EACH ROW EXECUTE FUNCTION visits_transition_allowed();

-- A visit's doctor is always a clinician of that clinic.
CREATE OR REPLACE FUNCTION visits_doctor_role() RETURNS trigger AS $$
DECLARE u record;
BEGIN
  IF NEW.assigned_doctor_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT role INTO u FROM users WHERE id = NEW.assigned_doctor_id;
  IF NOT FOUND OR u.role NOT IN ('admin','doctor') THEN
    RAISE EXCEPTION 'assigned_doctor_id % is not a clinician', NEW.assigned_doctor_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS visits_doctor_role ON visits;
CREATE TRIGGER visits_doctor_role BEFORE INSERT OR UPDATE OF assigned_doctor_id ON visits
FOR EACH ROW EXECUTE FUNCTION visits_doctor_role();

-- A support session is valid only while it is open, unexpired, escalated when a
-- write is attempted, backed by an active platform account, and acting as the
-- clinic's current owner.
CREATE OR REPLACE FUNCTION assert_support_session_valid(
  p_session text,
  p_clinic  text,
  p_subject text,
  p_write   boolean
) RETURNS void AS $$
DECLARE
  s  support_sessions%rowtype;
  sa record;
BEGIN
  SELECT * INTO s FROM support_sessions WHERE id = p_session FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown support session %', p_session USING ERRCODE = '23503';
  END IF;
  IF s.clinic_id <> p_clinic THEN
    RAISE EXCEPTION 'support session % is bound to clinic %, not %', p_session, s.clinic_id, p_clinic
      USING ERRCODE = '23514';
  END IF;
  IF s.subject_user_id <> p_subject THEN
    RAISE EXCEPTION 'support session % acts as %, not %', p_session, s.subject_user_id, p_subject
      USING ERRCODE = '23514';
  END IF;
  IF s.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'support session % ended at %', p_session, s.ended_at USING ERRCODE = '23514';
  END IF;
  IF s.expires_at <= now() THEN
    RAISE EXCEPTION 'support session % expired at %', p_session, s.expires_at USING ERRCODE = '23514';
  END IF;
  SELECT role, is_blocked INTO sa FROM users WHERE id = s.superadmin_id;
  IF NOT FOUND OR sa.role <> 'superadmin' THEN
    RAISE EXCEPTION 'support session % has no active platform account', p_session USING ERRCODE = '23514';
  END IF;
  IF sa.is_blocked THEN
    RAISE EXCEPTION 'support session % platform account is blocked', p_session USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM clinics c WHERE c.id = s.clinic_id AND c.owner_id = s.subject_user_id
  ) THEN
    RAISE EXCEPTION 'support session % subject is no longer the clinic owner', p_session
      USING ERRCODE = '23514';
  END IF;
  IF p_write AND s.escalated_at IS NULL THEN
    RAISE EXCEPTION 'support session % is read-only', p_session USING ERRCODE = '23514';
  END IF;
END $$ LANGUAGE plpgsql;

-- The single actor rule. Three kinds, no fourth way in.
CREATE OR REPLACE FUNCTION assert_actor_may_act(
  p_clinic  text,
  p_actor   text,
  p_kind    text,
  p_session text
) RETURNS void AS $$
DECLARE u record;
BEGIN
  SELECT clinic_id, role, is_blocked INTO u FROM users WHERE id = p_actor;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown actor %', p_actor USING ERRCODE = '23503';
  END IF;
  IF u.is_blocked THEN
    RAISE EXCEPTION 'actor % is blocked', p_actor USING ERRCODE = '23514';
  END IF;

  IF p_kind = 'member' THEN
    IF p_session IS NOT NULL THEN
      RAISE EXCEPTION 'actor kind member cannot carry a support session' USING ERRCODE = '23514';
    END IF;
    IF u.clinic_id <> p_clinic THEN
      RAISE EXCEPTION 'actor % is not a member of clinic %', p_actor, p_clinic USING ERRCODE = '23514';
    END IF;
  ELSIF p_kind = 'platform_direct' THEN
    IF p_session IS NOT NULL THEN
      RAISE EXCEPTION 'actor kind platform_direct cannot carry a support session' USING ERRCODE = '23514';
    END IF;
    IF u.role <> 'superadmin' THEN
      RAISE EXCEPTION 'actor % is not a platform account', p_actor USING ERRCODE = '23514';
    END IF;
  ELSIF p_kind = 'support_session' THEN
    IF p_session IS NULL THEN
      RAISE EXCEPTION 'actor kind support_session needs a session id' USING ERRCODE = '23514';
    END IF;
    PERFORM assert_support_session_valid(p_session, p_clinic, p_actor, true);
  ELSE
    RAISE EXCEPTION 'unknown actor kind %', p_kind USING ERRCODE = '23514';
  END IF;
END $$ LANGUAGE plpgsql;

-- A session row is created only for an active platform account acting as the
-- clinic's current owner, cannot outlive 60 minutes, and cannot be edited back
-- into an earlier state.
CREATE OR REPLACE FUNCTION support_sessions_guard() RETURNS trigger AS $$
DECLARE
  sa  record;
  sub record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT role, is_blocked INTO sa FROM users WHERE id = NEW.superadmin_id;
    IF NOT FOUND OR sa.role <> 'superadmin' OR sa.is_blocked THEN
      RAISE EXCEPTION 'a support session needs an active platform account' USING ERRCODE = '23514';
    END IF;
    SELECT clinic_id, is_blocked INTO sub FROM users WHERE id = NEW.subject_user_id;
    IF NOT FOUND OR sub.clinic_id <> NEW.clinic_id OR sub.is_blocked THEN
      RAISE EXCEPTION 'support session subject % is not a member of clinic %',
        NEW.subject_user_id, NEW.clinic_id USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM clinics c WHERE c.id = NEW.clinic_id AND c.owner_id = NEW.subject_user_id
    ) THEN
      RAISE EXCEPTION 'a support session may only act as the clinic owner' USING ERRCODE = '23514';
    END IF;
    IF NEW.expires_at > NEW.started_at + interval '60 minutes' THEN
      RAISE EXCEPTION 'a support session may not last more than 60 minutes' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id <> OLD.id
     OR NEW.clinic_id <> OLD.clinic_id
     OR NEW.superadmin_id <> OLD.superadmin_id
     OR NEW.subject_user_id <> OLD.subject_user_id
     OR NEW.started_at <> OLD.started_at
     OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'support session identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.escalated_at IS NOT NULL
     AND (NEW.escalated_at IS DISTINCT FROM OLD.escalated_at
          OR NEW.escalation_reason IS DISTINCT FROM OLD.escalation_reason) THEN
    RAISE EXCEPTION 'support session escalation cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF OLD.ended_at IS NOT NULL AND NEW.ended_at IS DISTINCT FROM OLD.ended_at THEN
    RAISE EXCEPTION 'support session already ended' USING ERRCODE = '23514';
  END IF;
  IF NEW.ended_at IS NOT NULL AND NEW.escalated_at IS NOT NULL AND NEW.ended_at < NEW.escalated_at THEN
    RAISE EXCEPTION 'support session cannot end before it was escalated' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS support_sessions_guard ON support_sessions;
CREATE TRIGGER support_sessions_guard BEFORE INSERT OR UPDATE ON support_sessions
FOR EACH ROW EXECUTE FUNCTION support_sessions_guard();

-- Actor columns on visits: opened_by and cancelled_by, each with its kind.
CREATE OR REPLACE FUNCTION visits_actor_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.opened_by IS NOT NULL THEN
    PERFORM assert_actor_may_act(NEW.clinic_id, NEW.opened_by, NEW.opened_by_kind, NEW.support_session_id);
  END IF;
  IF NEW.cancelled_by IS NOT NULL THEN
    PERFORM assert_actor_may_act(NEW.clinic_id, NEW.cancelled_by, NEW.cancelled_by_kind, NEW.support_session_id);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS visits_actor_guard ON visits;
CREATE TRIGGER visits_actor_guard
BEFORE INSERT OR UPDATE OF opened_by, opened_by_kind, cancelled_by, cancelled_by_kind, clinic_id
ON visits FOR EACH ROW EXECUTE FUNCTION visits_actor_guard();

-- Waiver actors.
CREATE OR REPLACE FUNCTION visit_waivers_actor_guard() RETURNS trigger AS $$
BEGIN
  PERFORM assert_actor_may_act(NEW.clinic_id, NEW.waived_by, NEW.waived_by_kind, NEW.support_session_id);
  IF NEW.revoked_by IS NOT NULL THEN
    PERFORM assert_actor_may_act(NEW.clinic_id, NEW.revoked_by, NEW.revoked_by_kind, NEW.support_session_id);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS visit_waivers_actor_guard ON visit_waivers;
CREATE TRIGGER visit_waivers_actor_guard
BEFORE INSERT OR UPDATE OF waived_by, waived_by_kind, revoked_by, revoked_by_kind, clinic_id
ON visit_waivers FOR EACH ROW EXECUTE FUNCTION visit_waivers_actor_guard();

-- Event actors. The actor's clinic and the platform account behind a session
-- are derived here, never supplied by the caller.
CREATE OR REPLACE FUNCTION financial_events_actor_guard() RETURNS trigger AS $$
DECLARE
  u record;
  s record;
BEGIN
  SELECT clinic_id INTO u FROM users WHERE id = NEW.actor_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown actor %', NEW.actor_id USING ERRCODE = '23503';
  END IF;
  NEW.actor_clinic_id := u.clinic_id;

  IF NEW.support_session_id IS NOT NULL THEN
    SELECT superadmin_id INTO s FROM support_sessions WHERE id = NEW.support_session_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'unknown support session %', NEW.support_session_id USING ERRCODE = '23503';
    END IF;
    NEW.support_session_by := s.superadmin_id;
  ELSE
    NEW.support_session_by := NULL;
  END IF;

  PERFORM assert_actor_may_act(NEW.clinic_id, NEW.actor_id, NEW.actor_kind, NEW.support_session_id);
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS financial_events_actor_guard ON financial_events;
CREATE TRIGGER financial_events_actor_guard
BEFORE INSERT OR UPDATE OF actor_id, actor_kind, support_session_id, clinic_id, scope, patient_id, visit_id
ON financial_events FOR EACH ROW EXECUTE FUNCTION financial_events_actor_guard();

CREATE OR REPLACE FUNCTION visit_events_actor_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.actor_id IS NOT NULL THEN
    PERFORM assert_actor_may_act(NEW.clinic_id, NEW.actor_id, NEW.actor_kind, NEW.support_session_id);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS visit_events_actor_guard ON visit_events;
CREATE TRIGGER visit_events_actor_guard
BEFORE INSERT OR UPDATE OF actor_id, actor_kind, support_session_id, clinic_id
ON visit_events FOR EACH ROW EXECUTE FUNCTION visit_events_actor_guard();

-- ---------------------------------------------------------------------------
-- 11. Append-only and deletion protection.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION reject_row_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '23514';
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_row_delete() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows cannot be deleted', TG_TABLE_NAME USING ERRCODE = '23514';
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS financial_events_append_only ON financial_events;
CREATE TRIGGER financial_events_append_only BEFORE UPDATE OR DELETE ON financial_events
FOR EACH ROW EXECUTE FUNCTION reject_row_change();

DROP TRIGGER IF EXISTS visit_events_append_only ON visit_events;
CREATE TRIGGER visit_events_append_only BEFORE UPDATE OR DELETE ON visit_events
FOR EACH ROW EXECUTE FUNCTION reject_row_change();

DROP TRIGGER IF EXISTS cash_transactions_no_delete ON cash_transactions;
CREATE TRIGGER cash_transactions_no_delete BEFORE DELETE ON cash_transactions
FOR EACH ROW EXECUTE FUNCTION reject_row_delete();

DROP TRIGGER IF EXISTS visit_waivers_no_delete ON visit_waivers;
CREATE TRIGGER visit_waivers_no_delete BEFORE DELETE ON visit_waivers
FOR EACH ROW EXECUTE FUNCTION reject_row_delete();

-- ---------------------------------------------------------------------------
-- 12. The queue condition invariant. Deferred to commit, so a void and a
-- return in one transaction pass, while a committed queued visit with no paid
-- row and no active waiver cannot exist.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_visit_has_condition(p_visit text) RETURNS void AS $$
DECLARE v record;
BEGIN
  IF p_visit IS NULL THEN
    RETURN;
  END IF;
  SELECT status INTO v FROM visits WHERE id = p_visit;
  IF NOT FOUND OR v.status <> 'queued' THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM cash_transactions WHERE visit_id = p_visit AND status = 'paid')
     OR EXISTS (SELECT 1 FROM visit_waivers WHERE visit_id = p_visit AND revoked_at IS NULL) THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'visit % is queued without a condition', p_visit USING ERRCODE = '23514';
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION visit_condition_trigger() RETURNS trigger AS $$
DECLARE v text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v := OLD.visit_id;
  ELSE
    v := NEW.visit_id;
  END IF;
  PERFORM assert_visit_has_condition(v);
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION visits_condition_trigger() RETURNS trigger AS $$
BEGIN
  PERFORM assert_visit_has_condition(NEW.id);
  RETURN NULL;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS visits_condition_invariant ON visits;
CREATE CONSTRAINT TRIGGER visits_condition_invariant
AFTER INSERT OR UPDATE ON visits
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION visits_condition_trigger();

DROP TRIGGER IF EXISTS cash_transactions_condition_invariant ON cash_transactions;
CREATE CONSTRAINT TRIGGER cash_transactions_condition_invariant
AFTER INSERT OR UPDATE OR DELETE ON cash_transactions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION visit_condition_trigger();

DROP TRIGGER IF EXISTS visit_waivers_condition_invariant ON visit_waivers;
CREATE CONSTRAINT TRIGGER visit_waivers_condition_invariant
AFTER INSERT OR UPDATE OR DELETE ON visit_waivers
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION visit_condition_trigger();

-- ---------------------------------------------------------------------------
-- 13. Record the migration.
-- ---------------------------------------------------------------------------
INSERT INTO schema_migrations (id) VALUES ('20261205_visits_schema')
ON CONFLICT (id) DO NOTHING;
