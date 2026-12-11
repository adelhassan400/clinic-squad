-- Phase 2 of the visits schema: the two integrity constraints that need the new
-- code live first.
--
-- Phase 1 (20261205_visits_schema.sql) creates the tables, columns, functions,
-- triggers and the append-only rules, and is safe to apply while the previous
-- release is still serving traffic: none of it is reachable from the old code
-- paths. These two foreign keys are different. The pre-gate code records a cash
-- row, and sets patients.active_visit_id, to a visit id that no `visits` row
-- backs, so adding them before the new code is live turns ordinary checkout and
-- queueing into failures, whether or not VISITS_GATE_ENABLED is on.
--
-- Intended order:
--   1. apply 20261205_visits_schema.sql (phase 1);
--   2. deploy the new code with VISITS_GATE_ENABLED off;
--   3. apply this file.
--
-- Rollback after this file:
--   ALTER TABLE cash_transactions DROP CONSTRAINT cash_visit_same_clinic_patient;
--   ALTER TABLE patients DROP CONSTRAINT patients_active_visit_same_patient;
-- Both are NOT VALID, so dropping them is instant and loses nothing. A code-only
-- rollback needs those two statements; phase 1 itself needs no rollback, because
-- the old code ignores everything it adds.
--
-- Idempotent, like phase 1: it records itself in schema_migrations.

DO $$
BEGIN
  IF to_regclass('public.visits') IS NULL THEN
    RAISE EXCEPTION 'apply 20261205_visits_schema (phase 1) before the constraints';
  END IF;
END $$;

DO $$
BEGIN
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

END $$;

DO $$
BEGIN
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

INSERT INTO schema_migrations (id) VALUES ('20261211_visits_schema_constraints')
ON CONFLICT (id) DO NOTHING;
