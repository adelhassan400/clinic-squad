import { and, eq, like } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db, auditLogsTable } from "@workspace/db";

/**
 * Support sessions ("Login as admin") live in the bearer token, so everything
 * the server needs to validate one travels with the request. There is no
 * support_sessions table yet: the audit log is the session ledger. Starting a
 * session, escalating it and ending it each write one row whose details begin
 * with `session=<id> clinic=<clinicId> `, which is what makes an ended session
 * detectable on the next request without a schema change.
 */
export const SUPPORT_SESSION_TTL_MS = 60 * 60 * 1000; // 60 minutes

export const SUPPORT_SESSION_START_ACTION = "IMPERSONATE_CLINIC_ADMIN";
export const SUPPORT_SESSION_ESCALATE_ACTION = "IMPERSONATE_CLINIC_ESCALATE";
export const SUPPORT_SESSION_END_ACTION = "IMPERSONATE_CLINIC_END";
export const SUPPORT_SESSION_WRITE_ACTION = "IMPERSONATE_CLINIC_WRITE";

export function newSupportSessionId(): string {
  return randomUUID();
}

/** Every support-session audit row starts with this, so the id can be found later. */
export function supportSessionAuditPrefix(sessionId: string, clinicId: string): string {
  return `session=${sessionId} clinic=${clinicId} `;
}

/** True once an end row exists for this session, whichever superadmin wrote it. */
export async function isSupportSessionEnded(sessionId: string): Promise<boolean> {
  const rows = await db
    .select({ id: auditLogsTable.id })
    .from(auditLogsTable)
    .where(
      and(
        eq(auditLogsTable.action, SUPPORT_SESSION_END_ACTION),
        like(auditLogsTable.details, `session=${sessionId} %`),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
