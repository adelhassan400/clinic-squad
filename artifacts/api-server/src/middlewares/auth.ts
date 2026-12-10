import type { Request, Response, NextFunction } from "express";
import { eq } from "drizzle-orm";
import { db, clinicsTable, usersTable, auditLogsTable } from "@workspace/db";
import { randomUUID } from "node:crypto";
import { verifyTokenClaims, type ImpersonationClaim } from "../lib/auth-security.js";
import { canAccessFinance, canCollectPayment, isPreActivationClinicStatus } from "../lib/access-policy.js";
import {
  SUPPORT_SESSION_WRITE_ACTION,
  isSupportSessionEnded,
  supportSessionAuditPrefix,
} from "../lib/support-session.js";

export interface AuthedUser {
  id: string;
  email: string;
  name: string;
  role: string;
  clinicId: string;
  /** Set when this request carries a superadmin support session. */
  impersonation?: ImpersonationClaim | null;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthedUser;
      /** True once resolveUser has resolved and enforced this request. */
      authEnforced?: boolean;
    }
  }
}

/** Every way a support session can fail, so a client can tell them apart. */
type SupportSessionFailure =
  | "support_session_legacy"
  | "support_session_expired"
  | "support_session_revoked";

function refuseSupportSession(res: Response, code: SupportSessionFailure): void {
  const message =
    code === "support_session_legacy"
      ? "This support session token was issued before session validation existed. Sign in again."
      : code === "support_session_expired"
        ? "This support session has expired. Sign in again."
        : "This support session is no longer valid. Sign in again.";
  res.status(401).json({ error: message, code });
}

/**
 * A support session is only as good as the state behind it, and that state
 * lives outside the token. Checked on every request: the superadmin who
 * started it must still be an active superadmin, the session must not have
 * been ended, the clinic must still belong to the account the session acts as,
 * and that account must still belong to the same clinic.
 */
async function supportSessionFailure(
  user: { id: string; clinicId: string },
  session: ImpersonationClaim,
): Promise<SupportSessionFailure | null> {
  if (user.clinicId !== session.clinicId) return "support_session_revoked";

  const admin = (
    await db
      .select({ role: usersTable.role, isBlocked: usersTable.isBlocked })
      .from(usersTable)
      .where(eq(usersTable.id, session.by))
      .limit(1)
  )[0];
  if (!admin || admin.role !== "superadmin" || admin.isBlocked) return "support_session_revoked";

  const clinic = (
    await db
      .select({ ownerId: clinicsTable.ownerId, status: clinicsTable.status })
      .from(clinicsTable)
      .where(eq(clinicsTable.id, session.clinicId))
      .limit(1)
  )[0];
  if (!clinic) return "support_session_revoked";
  // The session acts as the clinic's owner. If the clinic changed hands, the
  // session no longer represents anyone the superadmin was asked to help.
  if (clinic.ownerId !== user.id) return "support_session_revoked";
  if (clinic.status === "blocked" || clinic.status === "deactivated") return "support_session_revoked";

  if (await isSupportSessionEnded(session.sessionId)) return "support_session_revoked";
  return null;
}

/**
 * A read-only support session may read clinic data and nothing else. This is
 * checked here, in the one function every authenticated route goes through,
 * so no router can be mounted in a way that skips it. The escalation endpoint
 * itself is exempt: that is how a session stops being read-only.
 */
const SUPPORT_ESCALATE_PATH = "/api/support/escalate";

function isReadOnlyImpersonation(req: Request): boolean {
  if (!req.authUser?.impersonation?.readOnly) return false;
  if (["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) return false;
  return req.originalUrl.split("?")[0] !== SUPPORT_ESCALATE_PATH;
}

/**
 * Every write made inside an escalated support session is recorded, so the
 * audit log shows which actions followed the escalation and why. The row is
 * written before the handler runs: it records the attempted action, not its
 * outcome. It names the superadmin and the session, so a write can always be
 * traced back to the person and the session that made it.
 */
async function recordEscalatedWrite(req: Request): Promise<void> {
  const impersonation = req.authUser?.impersonation;
  if (!impersonation || impersonation.readOnly) return;
  if (["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) return;
  await db.insert(auditLogsTable).values({
    id: randomUUID(),
    adminId: impersonation.by,
    adminEmail: req.authUser!.email,
    action: SUPPORT_SESSION_WRITE_ACTION,
    details:
      supportSessionAuditPrefix(impersonation.sessionId, impersonation.clinicId) +
      `${req.method.toUpperCase()} ${req.originalUrl.split("?")[0]} as ` +
      `${req.authUser!.email} (${req.authUser!.id}) in clinic ${req.authUser!.clinicId}` +
      (impersonation.reason ? ` - escalated for: ${impersonation.reason}` : ""),
  });
}

/**
 * The single place a bearer token becomes a request identity. Token validity,
 * support-session validity, the read-only rule and the escalated-write audit
 * all live here, so every guard below (and any router built on them) inherits
 * them. Returns null after writing the response.
 */
async function resolveUser(req: Request, res: Response): Promise<AuthedUser | null> {
  // Stacked guards on one route resolve the identity once, so a write is not
  // audited twice.
  if (req.authUser && req.authEnforced) return req.authUser;

  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  const claims = verifyTokenClaims(header.slice("Bearer ".length));
  if (!claims) {
    res.status(401).json({ error: "Invalid token" });
    return null;
  }
  if (claims.supportSessionError === "legacy") {
    refuseSupportSession(res, "support_session_legacy");
    return null;
  }
  if (claims.supportSessionError === "expired") {
    refuseSupportSession(res, "support_session_expired");
    return null;
  }

  const userId = claims.userId;
  const rows = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  const user = rows[0];
  if (!user) {
    res.status(401).json({ error: "Invalid token" });
    return null;
  }
  if (user.isBlocked) {
    res.status(403).json({ error: "Account deactivated" });
    return null;
  }
  // Check stored state on every request, including sessions issued before containment.
  if (!user.emailVerifiedAt) {
    res.status(403).json({
      error: "Email verification is temporarily unavailable. This unverified account cannot sign in.",
      code: "email_not_verified",
    });
    return null;
  }

  const session = claims.impersonation;
  if (session) {
    const failure = await supportSessionFailure({ id: user.id, clinicId: user.clinicId }, session);
    if (failure) {
      refuseSupportSession(res, failure);
      return null;
    }
  }

  const authedUser: AuthedUser = {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    clinicId: user.clinicId,
    impersonation: session,
  };
  req.authUser = authedUser;

  if (session) {
    if (isReadOnlyImpersonation(req)) {
      res.status(403).json({
        error: "This support session is read-only",
        code: "impersonation_read_only",
      });
      return null;
    }
    await recordEscalatedWrite(req);
  }

  req.authEnforced = true;
  return authedUser;
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = await resolveUser(req, res);
  if (!user) return;
  req.authUser = user;
  next();
}

/**
 * Requires a valid Bearer token AND that the authenticated user belongs to
 * the clinic referenced in req.params.clinicId (superadmins bypass the
 * ownership check so they can manage all clinics). Authentication, the
 * support-session rules and the escalated-write audit come from resolveUser,
 * exactly as they do for requireAuth.
 */
export async function requireClinicAccess(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = await resolveUser(req, res);
  if (!user) return;
  req.authUser = user;

  const { clinicId } = req.params as { clinicId?: string };
  if (clinicId && user.clinicId !== clinicId && user.role !== "superadmin") {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  if (user.role !== "superadmin") {
    const clinic = (await db.select({ status: clinicsTable.status }).from(clinicsTable).where(eq(clinicsTable.id, user.clinicId)).limit(1))[0];
    if (clinic?.status === "blocked" || clinic?.status === "deactivated") {
      res.status(403).json({ error: "Clinic access is deactivated", code: "CLINIC_DEACTIVATED" });
      return;
    }
    // Clinics awaiting activation may not use clinic data until an admin activates them.
    if (isPreActivationClinicStatus(clinic?.status)) {
      res.status(403).json({ error: "Clinic is awaiting activation", code: "CLINIC_PENDING" });
      return;
    }
  }
  next();
}

/**
 * For routers that only use requireAuth: blocks clinic data access while the
 * user's clinic is awaiting activation (superadmins bypass). Does not touch
 * subscription or expiry handling.
 */
export async function requireActiveClinic(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = req.authUser;
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (user.role !== "superadmin") {
    const clinic = (await db.select({ status: clinicsTable.status }).from(clinicsTable).where(eq(clinicsTable.id, user.clinicId)).limit(1))[0];
    if (isPreActivationClinicStatus(clinic?.status)) {
      res.status(403).json({ error: "Clinic is awaiting activation", code: "CLINIC_PENDING" });
      return;
    }
  }
  next();
}

/** True when the user is the clinic's founding owner (authoritative owner_id). */
export async function isClinicFounder(user: AuthedUser): Promise<boolean> {
  const clinic = (await db.select({ ownerId: clinicsTable.ownerId }).from(clinicsTable).where(eq(clinicsTable.id, user.clinicId)).limit(1))[0];
  return !!clinic && clinic.ownerId === user.id;
}

// Finance data (reports, daily cash totals, manual records): owner-level roles,
// or the clinic's founding owner regardless of role (a founding doctor has the
// role "doctor" but still owns the clinic's finances).
export async function requireFinanceAccess(req: Request, res: Response, next: NextFunction): Promise<void> {
  const user = req.authUser;
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (canAccessFinance(user.role) || (await isClinicFounder(user))) {
    next();
    return;
  }
  res.status(403).json({ error: "Forbidden" });
}

// Recording money (collecting cash, marking paid): the reception desk and
// owner-level roles, plus the founding owner.
export async function requirePaymentCollectionAccess(req: Request, res: Response, next: NextFunction): Promise<void> {
  const user = req.authUser;
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (canCollectPayment(user.role) || (await isClinicFounder(user))) {
    next();
    return;
  }
  res.status(403).json({ error: "Only reception or clinic management can record payments" });
}

export function requireRole(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (!roles.includes(req.authUser.role)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    next();
  };
}

export function getMemberLimit(subscriptionStatus: string): number {
  switch (subscriptionStatus) {
    case "premium":
    case "trial":
      return 10;
    case "basic":
      return 2;
    default:
      return 0;
  }
}
