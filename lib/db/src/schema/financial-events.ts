import { pgTable, text, timestamp, date, numeric, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * The money ledger. Append-only: the triggers in
 * `lib/db/migrations/20261205_visits_schema.sql` reject UPDATE and DELETE, and
 * that file also carries the scope CHECK and the composite keys.
 *
 * `scope` separates a visit-scoped event (a payment recorded or voided, a
 * waiver) from a clinic-scoped one (a credit issued, which has no visit). A
 * visit-scoped row must carry both patient_id and visit_id; a clinic-scoped row
 * carries no visit at all. Nothing writes this table yet: PR A is structure
 * only.
 */

export const financialEventsTable = pgTable("financial_events", {
  id: text("id").primaryKey(),
  clinicId: text("clinic_id").notNull(),
  scope: text("scope").notNull(),
  patientId: text("patient_id"),
  visitId: text("visit_id"),
  action: text("action").notNull(),
  amount: numeric("amount", { precision: 10, scale: 2 }),
  reason: text("reason"),
  shiftDate: date("shift_date"),
  actorId: text("actor_id").notNull(),
  actorKind: text("actor_kind").notNull(),
  // Derived by trigger from users.clinic_id; never supplied by the caller.
  actorClinicId: text("actor_clinic_id").notNull(),
  supportSessionId: text("support_session_id"),
  // Derived by trigger from the session row: the platform account behind it.
  supportSessionBy: text("support_session_by"),
  details: jsonb("details").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertFinancialEventSchema = createInsertSchema(financialEventsTable).omit({
  createdAt: true,
  actorClinicId: true,
  supportSessionBy: true,
});
export type InsertFinancialEvent = z.infer<typeof insertFinancialEventSchema>;
export type FinancialEvent = typeof financialEventsTable.$inferSelect;
