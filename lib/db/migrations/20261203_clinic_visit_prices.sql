-- Additive pricing migration: versioned visit prices + appointment price link.
-- No existing row is changed. Requires explicit approval before any production run.

CREATE TABLE IF NOT EXISTS clinic_visit_prices (
  id text PRIMARY KEY,
  clinic_id text NOT NULL,
  visit_type text NOT NULL,
  doctor_id text,
  amount numeric(10,2) NOT NULL,
  currency char(3) NOT NULL DEFAULT 'EGP',
  effective_from timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One price version per clinic/visit type/doctor/effective time.
CREATE UNIQUE INDEX IF NOT EXISTS clinic_visit_prices_unique_version
  ON clinic_visit_prices (clinic_id, visit_type, coalesce(doctor_id, ''), effective_from);

CREATE INDEX IF NOT EXISTS clinic_visit_prices_lookup
  ON clinic_visit_prices (clinic_id, visit_type, effective_from DESC);

ALTER TABLE appointments ADD COLUMN IF NOT EXISTS price_id text;
