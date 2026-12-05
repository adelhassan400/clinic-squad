-- A1 (double payment): one cash ledger row per visit.
--
-- The API now locks the visit row and re-checks "already paid" inside the
-- transaction, so two concurrent requests cannot both record the same money.
-- This migration adds the database half of the guard: a visit id carried by the
-- ledger row and a unique index that makes a second row for the same visit
-- impossible, even from a code path that forgets the lock.
--
-- Safe on live data: both columns are nullable, existing rows keep NULL, and the
-- index only covers rows that have a visit id. No backfill, no guessing.
--
-- NOT applied to production. Run it on a throwaway database for tests, and on
-- production only with Adel's separate approval.

ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS active_visit_id text;

ALTER TABLE cash_transactions
  ADD COLUMN IF NOT EXISTS visit_id text;

CREATE UNIQUE INDEX IF NOT EXISTS cash_transactions_one_row_per_visit
  ON cash_transactions (clinic_id, visit_id)
  WHERE visit_id IS NOT NULL;
