import { pgTable, text, timestamp, numeric, integer, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const appointmentsTable = pgTable(
  "appointments",
  {
  id: text("id").primaryKey(),
  clinicId: text("clinic_id").notNull(),
  patientId: text("patient_id").notNull(),
  patientName: text("patient_name").notNull(),
  date: text("date").notNull(),
  time: text("time").notNull(),
  status: text("status").notNull().default("scheduled"),
  type: text("type").notNull(),
  notes: text("notes"),
  fee: numeric("fee", { precision: 10, scale: 2 }),
  // The clinic_visit_prices row the fee was resolved from at check-in; NULL
  // when no price was configured (fee stays NULL too, never a fake zero).
  priceId: text("price_id"),
  // The zone this booking's date was written in. The check-in check compares
  // the appointment date against today in this zone, not the clinic's current one.
  timeZoneAtBook: text("time_zone_at_book").notNull().default("Africa/Cairo"),
  doctorId: text("doctor_id"),
  serviceId: text("service_id"),
  durationMinutes: integer("duration_minutes"),
  confirmationStatus: text("confirmation_status").notNull().default("not_sent"),
  confirmationSentAt: timestamp("confirmation_sent_at", { withTimezone: true }),
  confirmationRespondedAt: timestamp("confirmation_responded_at", { withTimezone: true }),
  bookingSource: text("booking_source").notNull().default("manual"),
  recoveredFromAppointmentId: text("recovered_from_appointment_id"),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  cancellationReason: text("cancellation_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    index("appointments_clinic_date_status_idx").on(t.clinicId, t.date, t.status),
    index("appointments_clinic_doctor_date_idx").on(t.clinicId, t.doctorId, t.date),
    index("appointments_clinic_confirmation_idx").on(t.clinicId, t.confirmationStatus),
  ],
);

export const insertAppointmentSchema = createInsertSchema(appointmentsTable).omit({ createdAt: true, updatedAt: true });
export type InsertAppointment = z.infer<typeof insertAppointmentSchema>;
export type Appointment = typeof appointmentsTable.$inferSelect;
