-- Appointment Recovery V1 foundation.
-- Additive and idempotent. This migration does not enable the module for any
-- clinic and does not send WhatsApp messages.

ALTER TABLE appointments
  ADD COLUMN IF NOT EXISTS doctor_id text,
  ADD COLUMN IF NOT EXISTS service_id text,
  ADD COLUMN IF NOT EXISTS duration_minutes integer,
  ADD COLUMN IF NOT EXISTS confirmation_status text NOT NULL DEFAULT 'not_sent',
  ADD COLUMN IF NOT EXISTS confirmation_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS confirmation_responded_at timestamptz,
  ADD COLUMN IF NOT EXISTS booking_source text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS recovered_from_appointment_id text,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancellation_reason text;

ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS whatsapp_opt_in_at timestamptz,
  ADD COLUMN IF NOT EXISTS whatsapp_opt_out_at timestamptz,
  ADD COLUMN IF NOT EXISTS preferred_language text NOT NULL DEFAULT 'ar';

CREATE TABLE IF NOT EXISTS clinic_services (
  id text PRIMARY KEY,
  clinic_id text NOT NULL,
  name text NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 30,
  default_fee numeric(10, 2),
  recall_after_days integer,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS appointment_recovery_settings (
  clinic_id text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  confirmation_lead_hours integer NOT NULL DEFAULT 24,
  final_reminder_lead_hours integer NOT NULL DEFAULT 3,
  offer_hold_minutes integer NOT NULL DEFAULT 30,
  quiet_hours_start text NOT NULL DEFAULT '22:00',
  quiet_hours_end text NOT NULL DEFAULT '08:00',
  whatsapp_provider text NOT NULL DEFAULT 'disabled',
  whatsapp_sender_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cancellation_waitlist_entries (
  id text PRIMARY KEY,
  clinic_id text NOT NULL,
  patient_id text NOT NULL,
  doctor_id text,
  service_id text,
  duration_minutes integer NOT NULL DEFAULT 30,
  earliest_date text,
  latest_date text,
  preferred_time_from text,
  preferred_time_to text,
  accepts_same_day boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'waiting',
  notes text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS appointment_slot_offers (
  id text PRIMARY KEY,
  clinic_id text NOT NULL,
  cancelled_appointment_id text NOT NULL,
  waitlist_entry_id text NOT NULL,
  patient_id text NOT NULL,
  status text NOT NULL DEFAULT 'offered',
  offered_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz,
  created_appointment_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id text PRIMARY KEY,
  clinic_id text NOT NULL,
  patient_id text,
  appointment_id text,
  slot_offer_id text,
  direction text NOT NULL,
  provider text NOT NULL DEFAULT 'disabled',
  provider_message_id text,
  template_name text,
  status text NOT NULL DEFAULT 'queued',
  action text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text,
  scheduled_for timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS appointment_recovery_tasks (
  id text PRIMARY KEY,
  clinic_id text NOT NULL,
  patient_id text,
  appointment_id text,
  waitlist_entry_id text,
  slot_offer_id text,
  type text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  due_at timestamptz NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS appointments_clinic_date_status_idx
  ON appointments (clinic_id, date, status);
CREATE INDEX IF NOT EXISTS appointments_clinic_doctor_date_idx
  ON appointments (clinic_id, doctor_id, date);
CREATE INDEX IF NOT EXISTS appointments_clinic_confirmation_idx
  ON appointments (clinic_id, confirmation_status);
CREATE INDEX IF NOT EXISTS clinic_services_clinic_active_idx
  ON clinic_services (clinic_id, active);
CREATE INDEX IF NOT EXISTS cancellation_waitlist_clinic_status_idx
  ON cancellation_waitlist_entries (clinic_id, status, priority);
CREATE INDEX IF NOT EXISTS cancellation_waitlist_patient_idx
  ON cancellation_waitlist_entries (clinic_id, patient_id);
CREATE INDEX IF NOT EXISTS appointment_slot_offers_clinic_status_idx
  ON appointment_slot_offers (clinic_id, status, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS appointment_slot_offers_one_active_per_slot
  ON appointment_slot_offers (clinic_id, cancelled_appointment_id)
  WHERE status = 'offered';
CREATE INDEX IF NOT EXISTS whatsapp_messages_clinic_status_idx
  ON whatsapp_messages (clinic_id, status, scheduled_for);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_provider_message_idx
  ON whatsapp_messages (provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS appointment_recovery_tasks_due_idx
  ON appointment_recovery_tasks (status, due_at);
CREATE INDEX IF NOT EXISTS appointment_recovery_tasks_clinic_status_idx
  ON appointment_recovery_tasks (clinic_id, status, due_at);
CREATE INDEX IF NOT EXISTS appointment_recovery_tasks_appointment_idx
  ON appointment_recovery_tasks (clinic_id, appointment_id, type, status);
