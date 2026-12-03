-- Let clinics.trial_end_date be NULL so the 15-day trial starts at activation,
-- not at registration. Existing rows keep their current value.
-- Requires explicit approval before any production run.

ALTER TABLE clinics ALTER COLUMN trial_end_date DROP NOT NULL;
