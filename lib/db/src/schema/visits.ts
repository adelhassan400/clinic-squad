import { pgTable, text, timestamp, date, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * Visits, the visit state machine and the operational log.
 *
 * Columns only, on purpose. Every constraint, foreign key, unique index,
 * trigger and the transition seed live in
 * `lib/db/migrations/20261205_visits_schema.sql`, which is the authority for
 * this schema: it needs NOT VALID, DEFERRABLE, constraint triggers and a data
 * adoption step that drizzle cannot express. Apply that file to any database
 * that holds these tables, and do not run `drizzle-kit push` against it
 * afterwards, or the constraints it added will drift away from the schema.
 *
 * No service reads these tables yet: PR A is structure only.
 */

export const visitStatusTransitionsTable = pgTable("visit_status_transitions", {
  fromStatus: text("from_status").notNull(),
  toStatus: text("to_status").notNull(),
});

export const visitsTable = pgTable("visits", {
  id: text("id").primaryKey(),
  clinicId: text("clinic_id").notNull(),
  patientId: text("patient_id").notNull(),
  appointmentId: text("appointment_id"),
  visitType: text("visit_type").notNull(),
  assignedDoctorId: text("assigned_doctor_id"),
  status: text("status").notNull(),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  openedBy: text("opened_by").notNull(),
  openedByKind: text("opened_by_kind").notNull().default("member"),
  // Frozen at insert from clinics.time_zone. Validity of an existing visit is
  // always computed in this zone, never in the clinic's current one.
  timeZoneAtOpen: text("time_zone_at_open").notNull(),
  localDay: date("local_day").notNull(),
  queuedAt: timestamp("queued_at", { withTimezone: true }),
  startedAt: timestamp("started_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  cancelledBy: text("cancelled_by"),
  cancelledByKind: text("cancelled_by_kind"),
  cancelReason: text("cancel_reason"),
  supportSessionId: text("support_session_id"),
  source: text("source").notNull().default("api"),
});

export const visitWaiversTable = pgTable("visit_waivers", {
  id: text("id").primaryKey(),
  clinicId: text("clinic_id").notNull(),
  patientId: text("patient_id").notNull(),
  visitId: text("visit_id").notNull(),
  reason: text("reason").notNull(),
  waivedBy: text("waived_by").notNull(),
  waivedByKind: text("waived_by_kind").notNull().default("member"),
  supportSessionId: text("support_session_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedBy: text("revoked_by"),
  revokedByKind: text("revoked_by_kind"),
  revokeReason: text("revoke_reason"),
});

export const visitEventsTable = pgTable("visit_events", {
  id: text("id").primaryKey(),
  clinicId: text("clinic_id").notNull(),
  visitId: text("visit_id").notNull(),
  eventType: text("event_type").notNull(),
  actorId: text("actor_id"),
  actorKind: text("actor_kind"),
  supportSessionId: text("support_session_id"),
  details: jsonb("details").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertVisitSchema = createInsertSchema(visitsTable).omit({ openedAt: true });
export type InsertVisit = z.infer<typeof insertVisitSchema>;
export type Visit = typeof visitsTable.$inferSelect;
export type VisitWaiver = typeof visitWaiversTable.$inferSelect;
export type VisitEvent = typeof visitEventsTable.$inferSelect;
