import { pgTable, text, timestamp, numeric, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const cashTransactionsTable = pgTable(
  "cash_transactions",
  {
    id: text("id").primaryKey(),
    clinicId: text("clinic_id").notNull(),
    patientId: text("patient_id").notNull(),
    // The visit this money belongs to. Set when the visit is checked in, so the
    // unique index below allows exactly one ledger row per visit (audit A1).
    visitId: text("visit_id"),
    doctorId: text("doctor_id"),
    collectedBy: text("collected_by"),
    visitType: text("visit_type").notNull(),
    amount: numeric("amount", { precision: 10, scale: 2 }).notNull().default("0"),
    status: text("status").notNull(),
    paymentMethod: text("payment_method"),
    shiftDate: text("shift_date").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    // One ledger row per visit. Rows written before this column existed keep
    // visit_id NULL and are not covered, so history is untouched.
    uniqueIndex("cash_transactions_one_row_per_visit")
      .on(t.clinicId, t.visitId)
      .where(sql`${t.visitId} IS NOT NULL`),
  ],
);

export const insertCashTransactionSchema = createInsertSchema(cashTransactionsTable).omit({ createdAt: true, updatedAt: true });
export type InsertCashTransaction = z.infer<typeof insertCashTransactionSchema>;
export type CashTransaction = typeof cashTransactionsTable.$inferSelect;
