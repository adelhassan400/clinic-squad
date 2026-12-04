import type { Request } from "express";
import { Router } from "express";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { db, usersTable, clinicsTable, passwordResetTokensTable, authEventsTable, emailVerificationTokensTable, invitationsTable } from "@workspace/db";
import {
  RegisterUserBody,
  LoginUserBody,
  RequestPasswordResetBody,
  ResetPasswordBody,
  ChangePasswordBody,
} from "@workspace/api-zod";
import { randomUUID, randomBytes } from "crypto";
import {
  generateToken,
  verifyToken,
  hashToken,
  hashPassword,
  verifyPassword,
  isLegacyPasswordHash,
} from "../lib/auth-security.js";
import {
  reserveLoginAttempt,
  releaseLoginAttempt,
  getClientIp,
  unknownLoginSubject,
  THROTTLED_MESSAGE,
} from "../lib/login-throttle.js";

import { requireAuth } from "../middlewares/auth.js";
import { z } from "zod";

// Founders who do not practice as a doctor register with practicesAsDoctor=false: role "manager",
// no specialty. Omitted or true keeps the existing physician founder behavior.
const RegisterBody = RegisterUserBody.extend({
  specialty: z.string().optional(),
  practicesAsDoctor: z.boolean().optional(),
});

const router = Router();

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;


async function createRequestNumber(): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const now = new Date();
    const datePart = [
      now.getUTCFullYear(),
      String(now.getUTCMonth() + 1).padStart(2, "0"),
      String(now.getUTCDate()).padStart(2, "0"),
    ].join("");
    const candidate = `CS-${datePart}-${randomBytes(3).toString("hex").toUpperCase()}`;
    const existing = await db
      .select({ id: clinicsTable.id })
      .from(clinicsTable)
      .where(eq(clinicsTable.requestNumber, candidate))
      .limit(1);
    if (existing.length === 0) return candidate;
  }

  throw new Error("Unable to generate a unique trial request number");
}

type AuthEventType =
  | "login_success"
  | "login_failed"
  | "password_changed"
  | "password_reset"
  | "email_verified";

function clientIp(req: Request): string | null {
  return getClientIp(req);
}

function userAgent(req: Request): string | null {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" ? ua.slice(0, 500) : null;
}

async function recordAuthEvent(
  req: Request,
  userId: string,
  type: AuthEventType,
): Promise<void> {
  try {
    await db.insert(authEventsTable).values({
      id: randomUUID(),
      userId,
      type,
      ip: clientIp(req),
      userAgent: userAgent(req),
    });
  } catch {
    // Auth event logging is best-effort and must never break the auth flow.
  }
}

router.post("/register", async (req, res) => {
  const parsed = RegisterBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  }
  const { password, clinicName, ownerName, specialty, whatsappNumber, practicesAsDoctor } = parsed.data;
  const isPhysician = practicesAsDoctor !== false;
  if (isPhysician && (!specialty || specialty.trim().length < 2)) {
    return res.status(400).json({ error: "Invalid input", details: [{ path: ["specialty"], message: "Medical specialty is required for a practicing doctor" }] });
  }
  const email = parsed.data.email.trim().toLowerCase();

  const existing = await db.select().from(usersTable).where(eq(usersTable.email, email)).limit(1);
  if (existing.length > 0) {
    return res.status(409).json({ error: "Email already exists" });
  }

  const clinicId = randomUUID();
  const userId = randomUUID();
  const requestNumber = await createRequestNumber();
  const now = new Date();

  // Hybrid trial flow: every new clinic starts in pending_approval until an
  // admin activates it from the platform clinics page. The 15-day trial clock
  // starts at activation, not registration, so trialEndDate stays NULL here.
  // The user is logged in immediately so the frontend can route them to the
  // /pending-activation page.
  await db.insert(clinicsTable).values({
    id: clinicId,
    requestNumber,
    name: clinicName,
    ownerId: userId,
    status: "pending_approval",
    subscriptionStatus: "trial",
    trialEndDate: null,
    subscriptionPlan: null,
  });

  await db.insert(usersTable).values({
    id: userId,
    email,
    passwordHash: await hashPassword(password),
    name: ownerName,
    specialty: isPhysician ? specialty!.trim() : null,
    whatsappNumber: whatsappNumber.trim(),
    role: isPhysician ? "doctor" : "manager",
    clinicId,
    isBlocked: false,
    emailVerifiedAt: now,
  });

  const user = {
    id: userId,
    email,
    role: isPhysician ? "doctor" : "manager",
    clinicId: clinicId,
    name: ownerName,
    specialty: isPhysician ? specialty!.trim() : null,
    whatsappNumber: whatsappNumber.trim(),
    isBlocked: false,
    emailVerifiedAt: now.toISOString(),
  };
  const clinic = {
    id: clinicId,
    requestNumber,
    name: clinicName,
    ownerId: userId,
    status: "pending_approval",
    subscriptionStatus: "trial",
    trialEndDate: null,
    subscriptionPlan: null,
    createdAt: now.toISOString(),
  };

  await recordAuthEvent(req, userId, "login_success");

  return res.status(201).json({
    message:
      "Account created. Your request is pending approval — please contact support via WhatsApp to activate your 15-day free trial.",
    user,
    clinic,
    token: generateToken(userId),
  });
});

// Email delivery is not configured. Verification links are generated by a
// superadmin (POST /api/admin/email-verification-link, audit-logged) and
// delivered out of band; resend-verification never discloses a token.
router.post("/resend-verification", (_req, res) =>
  res.json({
    message:
      "If the email exists and is not yet verified, a verification link can be provided by the support team via WhatsApp.",
    verifyToken: null,
    verifyUrl: null,
    expiresAt: null,
  }),
);

// Consume a verification link. Tokens are stored as SHA-256 hashes, expire
// after 24 hours, and are single-use: the used_at claim is atomic, so a
// replayed link is rejected. A token either verifies an existing account
// (sets users.email_verified_at) or confirms the email of a pending
// invitation (flips it to "verified" so its accept link can proceed).
router.post("/verify-email", async (req, res) => {
  const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
  if (!token) return res.status(400).json({ error: "Token is required" });

  const row = (
    await db
      .select()
      .from(emailVerificationTokensTable)
      .where(eq(emailVerificationTokensTable.tokenHash, hashToken(token)))
      .limit(1)
  )[0];
  if (!row || row.usedAt || row.expiresAt.getTime() <= Date.now()) {
    return res
      .status(400)
      .json({ error: "Invalid or expired verification link", code: "INVALID_VERIFICATION_TOKEN" });
  }

  const claimed = await db
    .update(emailVerificationTokensTable)
    .set({ usedAt: new Date() })
    .where(and(eq(emailVerificationTokensTable.id, row.id), isNull(emailVerificationTokensTable.usedAt)))
    .returning({ id: emailVerificationTokensTable.id });
  if (claimed.length === 0) {
    return res
      .status(400)
      .json({ error: "Invalid or expired verification link", code: "INVALID_VERIFICATION_TOKEN" });
  }

  if (row.invitationId) {
    const updated = await db
      .update(invitationsTable)
      .set({ status: "verified" })
      .where(and(eq(invitationsTable.id, row.invitationId), eq(invitationsTable.status, "pending")))
      .returning({ id: invitationsTable.id });
    if (updated.length === 0) {
      return res
        .status(409)
        .json({ error: "Invitation is no longer pending", code: "INVITATION_NOT_PENDING" });
    }
    return res.json({ status: "verified", kind: "invitation" });
  }

  if (row.userId) {
    await db.update(usersTable).set({ emailVerifiedAt: new Date() }).where(eq(usersTable.id, row.userId));
    await recordAuthEvent(req, row.userId, "email_verified");
    return res.json({ status: "verified", kind: "account" });
  }

  return res
    .status(400)
    .json({ error: "Invalid verification link", code: "INVALID_VERIFICATION_TOKEN" });
});

let dummyHashPromise: Promise<string> | null = null;
function dummyPasswordHash(): Promise<string> {
  dummyHashPromise ??= hashPassword(randomBytes(16).toString("hex"));
  return dummyHashPromise;
}

router.post("/login", async (req, res) => {
  const parsed = LoginUserBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input" });
  }
  const { password } = parsed.data;
  const email = parsed.data.email.trim().toLowerCase();

  const users = await db.select().from(usersTable).where(eq(usersTable.email, email)).limit(1);
  const user = users[0];

  // Brute-force protection: a sliding window per account+IP, per account and
  // per IP. An unknown e-mail is tracked like a real one, so the response never
  // reveals whether the account exists. See lib/login-throttle.ts.
  const throttleSubject = user ? user.id : unknownLoginSubject(email);
  const throttle = await reserveLoginAttempt(throttleSubject, getClientIp(req), userAgent(req));
  if (throttle.blocked) {
    res.setHeader("Retry-After", String(throttle.retryAfterSeconds));
    return res.status(429).json({ error: THROTTLED_MESSAGE, code: "too_many_attempts" });
  }

  // For an unknown e-mail, still spend one password hash so timing does not
  // reveal whether the account exists.
  const passwordOk = user
    ? await verifyPassword(password, user.passwordHash)
    : (await verifyPassword(password, await dummyPasswordHash()), false);
  if (!user || !passwordOk) {
    // The attempt was already stored as a failure when it was reserved.
    return res.status(401).json({ error: "Invalid credentials" });
  }

  if (isLegacyPasswordHash(user.passwordHash)) {
    // Transparently upgrade pre-hardening SHA-256 password hashes to scrypt.
    try {
      await db
        .update(usersTable)
        .set({ passwordHash: await hashPassword(password) })
        .where(eq(usersTable.id, user.id));
    } catch {
      // The upgrade is best-effort; a failed rewrite must not block the login.
    }
  }

  // A blocked or unverified account does not get in, so the reserved attempt
  // stays stored as a failure (it is released only once the login can succeed).
  if (user.isBlocked) {
    return res.status(403).json({ error: "Account is blocked" });
  }

  if (!user.emailVerifiedAt) {
    return res.status(403).json({
      error: "Email not verified. Please contact the support team via WhatsApp to get a verification link.",
      code: "email_not_verified",
      email: user.email,
    });
  }

  // Right password on an account that can sign in: not a failure any more.
  await releaseLoginAttempt(throttle.reservationId);

  let clinic = null;
  if (user.clinicId) {
    const clinics = await db.select().from(clinicsTable).where(eq(clinicsTable.id, user.clinicId)).limit(1);
    clinic = clinics[0];
    
    if (clinic && clinic.subscriptionStatus === "trial" && clinic.trialEndDate && new Date() > clinic.trialEndDate) {
      await db.update(clinicsTable).set({ subscriptionStatus: "expired" }).where(eq(clinicsTable.id, clinic.id));
      clinic.subscriptionStatus = "expired";
    }
  }

  if (!clinic && user.role !== "superadmin") {
    return res.status(404).json({ error: "Clinic not found" });
  }

  const userObj = { id: user.id, email: user.email, role: user.role, clinicId: user.clinicId, name: user.name, specialty: user.specialty, whatsappNumber: user.whatsappNumber, isBlocked: user.isBlocked, emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null };
  const clinicObj = clinic ? {
    id: clinic.id,
    requestNumber: clinic.requestNumber ?? null,
    name: clinic.name,
    phone: clinic.phone ?? null,
    address: clinic.address ?? null,
    ownerId: clinic.ownerId,
    status: clinic.status,
    subscriptionStatus: clinic.subscriptionStatus,
    trialEndDate: clinic.trialEndDate ? clinic.trialEndDate.toISOString() : null,
    subscriptionPlan: clinic.subscriptionPlan,
    createdAt: clinic.createdAt.toISOString(),
  } : null;

  await recordAuthEvent(req, user.id, "login_success");
  return res.json({ user: userObj, clinic: clinicObj, token: generateToken(user.id) });
});

router.post("/forgot-password", async (req, res) => {
  const parsed = RequestPasswordResetBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input" });
  }
  const email = parsed.data.email.toLowerCase().trim();

  const users = await db.select().from(usersTable).where(eq(usersTable.email, email)).limit(1);
  const user = users[0];

  // The response is identical whether or not the email is registered, and it
  // never contains the reset token or link. Returning them here let anyone
  // take over an account knowing only its email address. Reset links are
  // delivered out of band: a superadmin can generate one for the user through
  // POST /api/admin/password-reset-link and share it via the clinic's
  // registered WhatsApp contact.
  const genericResponse = {
    message:
      "If that email is registered, a password reset link can be provided by the support team.",
    resetToken: null,
    resetUrl: null,
    expiresAt: null,
  };

  if (!user) {
    return res.json(genericResponse);
  }

  const plainToken = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);

  await db.insert(passwordResetTokensTable).values({
    id: randomUUID(),
    userId: user.id,
    tokenHash: hashToken(plainToken),
    expiresAt,
  });

  return res.json(genericResponse);
});

router.post("/reset-password", async (req, res) => {
  const parsed = ResetPasswordBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  }
  const { token, password } = parsed.data;
  const tokenHash = hashToken(token);

  const rows = await db
    .select()
    .from(passwordResetTokensTable)
    .where(
      and(
        eq(passwordResetTokensTable.tokenHash, tokenHash),
        isNull(passwordResetTokensTable.usedAt),
        gt(passwordResetTokensTable.expiresAt, new Date()),
      ),
    )
    .limit(1);

  const record = rows[0];
  if (!record) {
    return res.status(400).json({ error: "Invalid or expired reset token" });
  }

  await db.update(usersTable).set({ passwordHash: await hashPassword(password) }).where(eq(usersTable.id, record.userId));
  await db
    .update(passwordResetTokensTable)
    .set({ usedAt: new Date() })
    .where(eq(passwordResetTokensTable.id, record.id));

  await recordAuthEvent(req, record.userId, "password_reset");
  return res.json({ message: "Password updated successfully. You can now sign in." });
});

router.post("/change-password", requireAuth, async (req, res) => {
  const userId = userIdFromAuth(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });

  const parsed = ChangePasswordBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  }
  const { currentPassword, newPassword } = parsed.data;

  if (currentPassword === newPassword) {
    return res.status(400).json({ error: "New password must be different from current password" });
  }

  const users = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  const user = users[0];
  if (!user) return res.status(401).json({ error: "Invalid token" });

  if (!(await verifyPassword(currentPassword, user.passwordHash))) {
    return res.status(401).json({ error: "Current password is incorrect" });
  }

  await db.update(usersTable).set({ passwordHash: await hashPassword(newPassword) }).where(eq(usersTable.id, userId));

  await recordAuthEvent(req, userId, "password_changed");
  return res.json({ message: "Password changed successfully." });
});

router.get("/events", requireAuth, async (req, res) => {
  const userId = userIdFromAuth(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });

  const events = await db
    .select()
    .from(authEventsTable)
    .where(eq(authEventsTable.userId, userId))
    .orderBy(desc(authEventsTable.createdAt))
    .limit(20);

  return res.json(
    events.map((e) => ({
      id: e.id,
      type: e.type,
      ip: e.ip,
      userAgent: e.userAgent,
      createdAt: e.createdAt.toISOString(),
    })),
  );
});

function userIdFromAuth(req: any): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) return null;
  return verifyToken(authHeader.slice("Bearer ".length));
}

router.get("/me", requireAuth, async (req, res) => {
  const userId = userIdFromAuth(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });

  const users = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  const user = users[0];
  if (!user) {
    return res.status(401).json({ error: "Invalid token" });
  }

  return res.json({ id: user.id, email: user.email, role: user.role, clinicId: user.clinicId, name: user.name, specialty: user.specialty, whatsappNumber: user.whatsappNumber, isBlocked: user.isBlocked, emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null });
});

router.patch("/me", requireAuth, async (req, res) => {
  const userId = userIdFromAuth(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });

  const body = req.body ?? {};
  const updates: { name?: string; specialty?: string | null; whatsappNumber?: string | null } = {};
  if (typeof body.name === "string" && body.name.trim()) updates.name = body.name.trim();
  if (body.specialty === null || typeof body.specialty === "string") {
    updates.specialty = body.specialty === null ? null : (body.specialty as string).trim() || null;
  }
  if (body.whatsappNumber === null || typeof body.whatsappNumber === "string") {
    updates.whatsappNumber = body.whatsappNumber === null ? null : (body.whatsappNumber as string).trim() || null;
  }
  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: "No valid fields to update" });
  }

  await db.update(usersTable).set(updates).where(eq(usersTable.id, userId));
  const users = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  const user = users[0];
  if (!user) return res.status(404).json({ error: "User not found" });

  return res.json({ id: user.id, email: user.email, role: user.role, clinicId: user.clinicId, name: user.name, specialty: user.specialty, whatsappNumber: user.whatsappNumber, isBlocked: user.isBlocked, emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null });
});

export default router;
