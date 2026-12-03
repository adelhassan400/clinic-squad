import { pgTable, text, timestamp, numeric, char } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

/**
 * Versioned, append-only visit prices per clinic.
 *
 * A row never changes once written: a price change is a new row with a later
 * effective_from, so the price applied to a past visit stays auditable.
 * doctor_id NULL means the clinic-wide price for that visit type; a
 * doctor-specific row wins over the clinic-wide one. The visit's resolved
 * price is the newest row whose effective_from is not in the future.
 */
export const clinicVisitPricesTable = pgTable("clinic_visit_prices", {
  id: text("id").primaryKey(),
  clinicId: text("clinic_id").notNull(),
  visitType: text("visit_type").notNull(),
  doctorId: text("doctor_id"),
  amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
  currency: char("currency", { length: 3 }).notNull().default("EGP"),
  effectiveFrom: timestamp("effective_from", { withTimezone: true }).notNull().defaultNow(),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertClinicVisitPriceSchema = createInsertSchema(clinicVisitPricesTable).omit({
  createdAt: true,
});
export type InsertClinicVisitPrice = z.infer<typeof insertClinicVisitPriceSchema>;
export type ClinicVisitPrice = typeof clinicVisitPricesTable.$inferSelect;
