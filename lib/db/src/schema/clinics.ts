import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const clinicsTable = pgTable("clinics", {
  id: text("id").primaryKey(),
  requestNumber: text("request_number").unique(),
  name: text("name").notNull(),
  phone: text("phone"),
  address: text("address"),
  ownerId: text("owner_id").notNull(),
  status: text("status").notNull().default("pending"),
  subscriptionStatus: text("subscription_status").notNull().default("trial"),
  trialEndDate: timestamp("trial_end_date", { withTimezone: true }),
  subscriptionPlan: text("subscription_plan"),
  // The zone a new visit takes as its own at open. A visit keeps the zone it
  // was opened in, so changing this never moves an existing visit's day.
  timeZone: text("time_zone").notNull().default("Africa/Cairo"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const insertClinicSchema = createInsertSchema(clinicsTable).omit({ createdAt: true, updatedAt: true });
export type InsertClinic = z.infer<typeof insertClinicSchema>;
export type Clinic = typeof clinicsTable.$inferSelect;
