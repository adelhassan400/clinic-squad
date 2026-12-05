import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";

/**
 * Support sessions: a platform superadmin acting as a clinic's owner for a
 * bounded, auditable window. The row is what can be ended, expired and
 * revoked; tokens carry its id and every validation reads it.
 *
 * Constraints, the 60-minute guard and the immutability rules live in
 * `lib/db/migrations/20261205_visits_schema.sql`. Nothing writes this table
 * yet: the middleware that opens and validates sessions is a separate change.
 */

export const supportSessionsTable = pgTable(
  "support_sessions",
  {
    id: text("id").primaryKey(),
    clinicId: text("clinic_id").notNull(),
    superadminId: text("superadmin_id").notNull(),
    subjectUserId: text("subject_user_id").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    escalationReason: text("escalation_reason"),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedReason: text("ended_reason"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  },
  (t) => [index("support_sessions_open").on(t.clinicId)],
);

export type SupportSession = typeof supportSessionsTable.$inferSelect;
