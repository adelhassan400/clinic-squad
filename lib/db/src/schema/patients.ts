import { pgTable, text, integer, timestamp, numeric } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const patientsTable = pgTable("patients", {
  id: text("id").primaryKey(),
  clinicId: text("clinic_id").notNull(),
  code: text("code"),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  age: integer("age"),
  dateOfBirth: text("date_of_birth"),
  bloodType: text("blood_type"),
  allergies: text("allergies"),
  notes: text("notes"),
  visitType: text("visit_type"),
  assignedDoctorId: text("assigned_doctor_id"),
  status: text("status").notNull().default("registered"),
  paymentStatus: text("payment_status").notNull().default("unpaid"),
  paymentAmount: numeric("payment_amount", { precision: 10, scale: 2 }),
  paymentMethod: text("payment_method"),
  paymentReference: text("payment_reference"),
  paymentCollectedBy: text("payment_collected_by"),
  paymentShiftDate: text("payment_shift_date"),
  paymentReceivedAt: timestamp("payment_received_at", { withTimezone: true }),
  checkedInAt: timestamp("checked_in_at", { withTimezone: true }),
  activeAppointmentId: text("active_appointment_id"),
  // The current visit, used to tie the cash ledger row to this arrival only
  // (one payment per visit, audit A1). A new id is written on every check-in.
  activeVisitId: text("active_visit_id"),
  diagnosis: text("diagnosis"),
  clinicalNotes: text("clinical_notes"),
  chronicConditions: text("chronic_conditions"),
  whatsappOptInAt: timestamp("whatsapp_opt_in_at", { withTimezone: true }),
  whatsappOptOutAt: timestamp("whatsapp_opt_out_at", { withTimezone: true }),
  preferredLanguage: text("preferred_language").notNull().default("ar"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertPatientSchema = createInsertSchema(patientsTable).omit({ createdAt: true, updatedAt: true });
export type InsertPatient = z.infer<typeof insertPatientSchema>;
export type Patient = typeof patientsTable.$inferSelect;
