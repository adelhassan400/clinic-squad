import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * Optional appointment-recovery module.
 *
 * Every row is clinic-scoped. The module is disabled by default: creating
 * these tables does not send a message or change the existing clinic flow.
 * WhatsApp delivery is deliberately represented as queued work until a real
 * provider, approved templates, and a production scheduler are configured.
 */

export const clinicServicesTable = pgTable(
  "clinic_services",
  {
    id: text("id").primaryKey(),
    clinicId: text("clinic_id").notNull(),
    name: text("name").notNull(),
    durationMinutes: integer("duration_minutes").notNull().default(30),
    defaultFee: numeric("default_fee", { precision: 10, scale: 2 }),
    recallAfterDays: integer("recall_after_days"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [index("clinic_services_clinic_active_idx").on(t.clinicId, t.active)],
);

export const appointmentRecoverySettingsTable = pgTable("appointment_recovery_settings", {
  clinicId: text("clinic_id").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  confirmationLeadHours: integer("confirmation_lead_hours").notNull().default(24),
  finalReminderLeadHours: integer("final_reminder_lead_hours").notNull().default(3),
  offerHoldMinutes: integer("offer_hold_minutes").notNull().default(30),
  quietHoursStart: text("quiet_hours_start").notNull().default("22:00"),
  quietHoursEnd: text("quiet_hours_end").notNull().default("08:00"),
  whatsappProvider: text("whatsapp_provider").notNull().default("disabled"),
  whatsappSenderId: text("whatsapp_sender_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const cancellationWaitlistEntriesTable = pgTable(
  "cancellation_waitlist_entries",
  {
    id: text("id").primaryKey(),
    clinicId: text("clinic_id").notNull(),
    patientId: text("patient_id").notNull(),
    doctorId: text("doctor_id"),
    serviceId: text("service_id"),
    durationMinutes: integer("duration_minutes").notNull().default(30),
    earliestDate: text("earliest_date"),
    latestDate: text("latest_date"),
    preferredTimeFrom: text("preferred_time_from"),
    preferredTimeTo: text("preferred_time_to"),
    acceptsSameDay: boolean("accepts_same_day").notNull().default(true),
    priority: integer("priority").notNull().default(0),
    status: text("status").notNull().default("waiting"),
    notes: text("notes"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    index("cancellation_waitlist_clinic_status_idx").on(t.clinicId, t.status, t.priority),
    index("cancellation_waitlist_patient_idx").on(t.clinicId, t.patientId),
  ],
);

export const appointmentSlotOffersTable = pgTable(
  "appointment_slot_offers",
  {
    id: text("id").primaryKey(),
    clinicId: text("clinic_id").notNull(),
    cancelledAppointmentId: text("cancelled_appointment_id").notNull(),
    waitlistEntryId: text("waitlist_entry_id").notNull(),
    patientId: text("patient_id").notNull(),
    status: text("status").notNull().default("offered"),
    offeredAt: timestamp("offered_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    createdAppointmentId: text("created_appointment_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    index("appointment_slot_offers_clinic_status_idx").on(t.clinicId, t.status, t.expiresAt),
    uniqueIndex("appointment_slot_offers_one_active_per_slot")
      .on(t.clinicId, t.cancelledAppointmentId)
      .where(sql`${t.status} = 'offered'`),
  ],
);

export const whatsappMessagesTable = pgTable(
  "whatsapp_messages",
  {
    id: text("id").primaryKey(),
    clinicId: text("clinic_id").notNull(),
    patientId: text("patient_id"),
    appointmentId: text("appointment_id"),
    slotOfferId: text("slot_offer_id"),
    direction: text("direction").notNull(),
    provider: text("provider").notNull().default("disabled"),
    providerMessageId: text("provider_message_id"),
    templateName: text("template_name"),
    status: text("status").notNull().default("queued"),
    action: text("action"),
    payload: jsonb("payload").notNull().default({}),
    error: text("error"),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    index("whatsapp_messages_clinic_status_idx").on(t.clinicId, t.status, t.scheduledFor),
    uniqueIndex("whatsapp_messages_provider_message_idx")
      .on(t.provider, t.providerMessageId)
      .where(sql`${t.providerMessageId} IS NOT NULL`),
  ],
);

export const appointmentRecoveryTasksTable = pgTable(
  "appointment_recovery_tasks",
  {
    id: text("id").primaryKey(),
    clinicId: text("clinic_id").notNull(),
    patientId: text("patient_id"),
    appointmentId: text("appointment_id"),
    waitlistEntryId: text("waitlist_entry_id"),
    slotOfferId: text("slot_offer_id"),
    type: text("type").notNull(),
    status: text("status").notNull().default("pending"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    payload: jsonb("payload").notNull().default({}),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    index("appointment_recovery_tasks_due_idx").on(t.status, t.dueAt),
    index("appointment_recovery_tasks_clinic_status_idx").on(t.clinicId, t.status, t.dueAt),
    index("appointment_recovery_tasks_appointment_idx").on(t.clinicId, t.appointmentId, t.type, t.status),
  ],
);

export const insertClinicServiceSchema = createInsertSchema(clinicServicesTable).omit({ createdAt: true, updatedAt: true });
export const insertAppointmentRecoverySettingsSchema = createInsertSchema(appointmentRecoverySettingsTable).omit({ createdAt: true, updatedAt: true });
export const insertCancellationWaitlistEntrySchema = createInsertSchema(cancellationWaitlistEntriesTable).omit({ createdAt: true, updatedAt: true });
export const insertAppointmentSlotOfferSchema = createInsertSchema(appointmentSlotOffersTable).omit({ createdAt: true, updatedAt: true });
export const insertWhatsappMessageSchema = createInsertSchema(whatsappMessagesTable).omit({ createdAt: true, updatedAt: true });
export const insertAppointmentRecoveryTaskSchema = createInsertSchema(appointmentRecoveryTasksTable).omit({ createdAt: true, updatedAt: true });

export type ClinicService = typeof clinicServicesTable.$inferSelect;
export type AppointmentRecoverySettings = typeof appointmentRecoverySettingsTable.$inferSelect;
export type CancellationWaitlistEntry = typeof cancellationWaitlistEntriesTable.$inferSelect;
export type AppointmentSlotOffer = typeof appointmentSlotOffersTable.$inferSelect;
export type WhatsappMessage = typeof whatsappMessagesTable.$inferSelect;
export type AppointmentRecoveryTask = typeof appointmentRecoveryTasksTable.$inferSelect;

export type InsertClinicService = z.infer<typeof insertClinicServiceSchema>;
export type InsertAppointmentRecoverySettings = z.infer<typeof insertAppointmentRecoverySettingsSchema>;
export type InsertCancellationWaitlistEntry = z.infer<typeof insertCancellationWaitlistEntrySchema>;
