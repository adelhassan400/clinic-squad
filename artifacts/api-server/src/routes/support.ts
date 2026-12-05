import { Router } from "express";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, auditLogsTable, clinicsTable, usersTable } from "@workspace/db";
import { requireAuth } from "../middlewares/auth.js";
import { generateToken } from "../lib/auth-security.js";
import { SUPPORT_SESSION_ESCALATE_ACTION, supportSessionAuditPrefix } from "../lib/support-session.js";

/**
 * Support-session escalation.
 *
 * A support session starts read-only. When the customer's problem is a data
 * problem, the superadmin escalates the session they are already in: they give
 * a one-line reason, the escalation is written to the audit log, and the
 * session receives a new token that may write. The reason is required, so
 * write access is always an explicit, recorded decision rather than standing
 * access, and it travels with the token so every write made afterwards is
 * recorded against it.
 *
 * Escalation is one-way and does not extend the session: the new token keeps
 * the same session id and the same session expiry as the read-only one.
 */
const router = Router();

router.post("/escalate", requireAuth, async (req: any, res) => {
  const impersonation = req.authUser?.impersonation;
  if (!impersonation) {
    return res.status(403).json({ error: "Not a support session" });
  }
  if (!impersonation.readOnly) {
    return res.status(409).json({ error: "This support session can already write" });
  }
  const reason =
    typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 500) : "";
  if (reason.length < 5) {
    return res.status(400).json({
      error: "A reason of at least 5 characters is required to enable write access",
    });
  }

  const clinicId = req.authUser!.clinicId;
  const clinic = (
    await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1)
  )[0];
  if (!clinic) return res.status(404).json({ error: "Clinic not found" });

  const [superadmin] = await db
    .select({ email: usersTable.email })
    .from(usersTable)
    .where(eq(usersTable.id, impersonation.by))
    .limit(1);

  await db.insert(auditLogsTable).values({
    id: randomUUID(),
    adminId: impersonation.by,
    adminEmail: superadmin?.email ?? req.authUser!.email,
    action: SUPPORT_SESSION_ESCALATE_ACTION,
    details:
      supportSessionAuditPrefix(impersonation.sessionId, clinic.id) +
      `Enabled write access for the support session on ${clinic.name} (${clinic.id}) as ` +
      `${req.authUser!.email} (${req.authUser!.id}) - reason: ${reason}`,
  });

  const token = generateToken(req.authUser!.id, {
    by: impersonation.by,
    readOnly: false,
    reason,
    sessionId: impersonation.sessionId,
    sessionExpiresAt: impersonation.sessionExpiresAt,
    clinicId: impersonation.clinicId,
  });

  return res.json({
    token,
    sessionId: impersonation.sessionId,
    impersonation: {
      active: true,
      readOnly: false,
      reason,
      clinicId: clinic.id,
      clinicName: clinic.name,
      sessionId: impersonation.sessionId,
      expiresAt: new Date(impersonation.sessionExpiresAt).toISOString(),
    },
  });
});

export default router;
