import { hashToken as hashInviteToken } from "../lib/auth-security.js";
import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import { eq, and } from "drizzle-orm";
import { db, usersTable, clinicsTable, invitationsTable } from "@workspace/db";
import { CreateInvitationBody } from "@workspace/api-zod";
import { randomUUID, randomBytes } from "crypto";
import { requireAuth, requireRole, requireActiveClinic, getMemberLimit } from "../middlewares/auth.js";

const router = Router({ mergeParams: true });

const INVITE_TTL_DAYS = 7;

function newToken(): string {
  return randomBytes(24).toString("base64url");
}

function getParam(params: unknown, key: string): string {
  const value = (params as Record<string, string | string[] | undefined>)[key];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function isPending(status: string, expiresAt: Date): boolean {
  return status === "pending" && expiresAt.getTime() > Date.now();
}

// Team management (invite, revoke, remove) is limited to clinic admins, the clinic's founding owner
// (clinics.owner_id) and superadmin. Other doctors keep clinical access only.
async function requireTeamManager(req: Request, res: Response, next: NextFunction) {
  const user = req.authUser!;
  if (user.role === "superadmin" || user.role === "admin") return next();
  const clinicId = getParam(req.params, "clinicId");
  const clinic = (await db.select({ ownerId: clinicsTable.ownerId }).from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1))[0];
  if (user.clinicId === clinicId && clinic && clinic.ownerId === user.id) return next();
  res.status(403).json({ error: "Forbidden" });
}

router.use(requireAuth, requireActiveClinic);

// Ensure the authed user belongs to the clinic in the URL.
router.use((req, res, next): void => {
  const clinicId = getParam(req.params, "clinicId");
  if (!clinicId) {
    res.status(400).json({ error: "Missing clinicId" });
    return;
  }
  if (req.authUser!.clinicId !== clinicId && req.authUser!.role !== "superadmin") {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  next();
});

router.get("/members", async (req, res) => {
  const clinicId = getParam(req.params, "clinicId");

  const clinic = (
    await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1)
  )[0];
  if (!clinic) return res.status(404).json({ error: "Clinic not found" });

  const users = await db.select().from(usersTable).where(eq(usersTable.clinicId, clinicId));
  const invites = await db
    .select()
    .from(invitationsTable)
    .where(eq(invitationsTable.clinicId, clinicId));

  const members = users
    .filter((u) => u.role !== "superadmin" && !u.isBlocked)
    .map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      isOwner: u.id === clinic.ownerId,
      isBlocked: u.isBlocked,
      createdAt: u.createdAt.toISOString(),
    }));

  const pendingCount = invites.filter((i) => isPending(i.status, i.expiresAt)).length;
  const memberLimit = getMemberLimit(clinic.subscriptionStatus);
  const nonAdminMembers = members.filter((m) => m.role !== "admin").length;
  const usedSlots = nonAdminMembers + pendingCount;

  return res.json({
    members,
    pendingCount,
    memberLimit,
    usedSlots,
    plan: clinic.subscriptionStatus,
  });
});

router.delete("/members/:userId", requireTeamManager, async (req, res) => {
  const clinicId = getParam(req.params, "clinicId");
  const userId = getParam(req.params, "userId");
  const clinic = (
    await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1)
  )[0];
  if (!clinic) return res.status(404).json({ error: "Clinic not found" });
  if (clinic.ownerId === userId) {
    return res.status(403).json({ error: "Cannot remove the clinic owner" });
  }
  if (req.authUser!.id === userId) {
    return res.status(403).json({ error: "You cannot remove yourself" });
  }

  const target = (
    await db
      .select()
      .from(usersTable)
      .where(and(eq(usersTable.id, userId), eq(usersTable.clinicId, clinicId)))
      .limit(1)
  )[0];
  if (!target || target.role === "superadmin") {
    return res.status(404).json({ error: "Member not found" });
  }
  // Only the founding owner or a superadmin may remove an admin member.
  const actor = req.authUser!;
  if (target.role === "admin" && actor.role !== "superadmin" && clinic.ownerId !== actor.id) {
    return res.status(403).json({ error: "Only the clinic owner can remove an admin" });
  }

  // Deactivate instead of deleting: access and existing sessions end immediately (every request re-checks is_blocked),
  // while prescriptions, patient assignments and cash records that point at this user keep their history.
  await db
    .update(usersTable)
    .set({ isBlocked: true })
    .where(and(eq(usersTable.id, userId), eq(usersTable.clinicId, clinicId)));
  return res.status(204).send();
});

router.get("/invitations", requireTeamManager, async (req, res) => {
  const clinicId = getParam(req.params, "clinicId");
  const all = await db
    .select()
    .from(invitationsTable)
    .where(eq(invitationsTable.clinicId, clinicId));

  const pending = all.filter((i) => isPending(i.status, i.expiresAt));
  return res.json(
    pending.map((i) => ({
      id: i.id,
      clinicId: i.clinicId,
      email: i.email,
      name: i.name,
      role: i.role,
      // The raw invite token is never listed. It is shown exactly once, in the
      // create response, and only a SHA-256 hash is stored afterwards.
      status: i.status,
      invitedBy: i.invitedBy,
      expiresAt: i.expiresAt.toISOString(),
      createdAt: i.createdAt.toISOString(),
    }))
  );
});

router.post("/invitations", requireTeamManager, async (req, res) => {
  const clinicId = getParam(req.params, "clinicId");
  const parsed = CreateInvitationBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  }
  const email = parsed.data.email.toLowerCase().trim();
  const { name, role } = parsed.data;

  const clinic = (
    await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1)
  )[0];
  if (!clinic) return res.status(404).json({ error: "Clinic not found" });

  // Plan limit
  const users = await db.select().from(usersTable).where(eq(usersTable.clinicId, String(clinicId)));
  const invites = await db
    .select()
    .from(invitationsTable)
    .where(eq(invitationsTable.clinicId, String(clinicId)));
  const nonAdmin = users.filter((u) => u.role !== "admin" && u.role !== "superadmin" && !u.isBlocked).length;
  const pending = invites.filter((i) => isPending(i.status, i.expiresAt)).length;
  const limit = getMemberLimit(clinic.subscriptionStatus);

  if (nonAdmin + pending >= limit) {
    return res.status(402).json({
      error: "Plan member limit reached",
      limit,
      plan: clinic.subscriptionStatus,
    });
  }

  // Email uniqueness — not already on team
  const existingUser = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.email, email))
    .limit(1);
  if (existingUser.length > 0) {
    return res.status(409).json({ error: "Email already has an account" });
  }
  const existingPending = invites.find(
    (i) => i.email.toLowerCase() === email && isPending(i.status, i.expiresAt)
  );
  if (existingPending) {
    return res.status(409).json({ error: "Already invited" });
  }

  const id = randomUUID();
  const token = newToken();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + INVITE_TTL_DAYS);

  // Hash-only storage: the raw token is returned once, below, and never
  // persisted. Legacy rows may still carry a plaintext token until they expire.
  await db.insert(invitationsTable).values({
    id,
    clinicId: String(clinicId),
    email,
    name,
    role,
    token: null,
    tokenHash: hashInviteToken(token),
    status: "pending",
    invitedBy: req.authUser!.id,
    expiresAt,
  });

  return res.status(201).json({
    id,
    clinicId: String(clinicId),
    email,
    name,
    role,
    // Returned exactly once so the owner can share the link; not stored, never listed.
    token,
    status: "pending",
    invitedBy: req.authUser!.id,
    expiresAt: expiresAt.toISOString(),
    createdAt: new Date().toISOString(),
  });
});

router.delete(
  "/invitations/:invitationId",
  requireTeamManager,
  async (req, res) => {
    const clinicId = getParam(req.params, "clinicId");
    const invitationId = getParam(req.params, "invitationId");
    await db
      .update(invitationsTable)
      .set({ status: "revoked" })
      .where(
        and(eq(invitationsTable.id, String(invitationId)), eq(invitationsTable.clinicId, String(clinicId)))
      );
    return res.status(204).send();
  }
);

export default router;
