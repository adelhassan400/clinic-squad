import { Router } from "express";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  appointmentsTable,
  clinicVisitPricesTable,
  clinicsTable,
  patientsTable,
} from "@workspace/db/schema";
import { requireClinicAccess } from "../middlewares/auth.js";
import { canAccessFinance } from "../lib/access-policy.js";
import { resolveVisitPrice } from "../lib/visit-prices.js";

/**
 * Versioned visit prices. Reading the price history is owner-level only. Any
 * clinic member can resolve the current price (the desk needs it at check-in).
 * Only owner-level roles write. Prices are append-only: there is no update or
 * delete route, so the price a past visit was charged under never changes.
 */
const router = Router({ mergeParams: true });
router.use(requireClinicAccess);

async function isFounder(clinicId: string, userId: string): Promise<boolean> {
  const [clinic] = await db
    .select({ ownerId: clinicsTable.ownerId })
    .from(clinicsTable)
    .where(eq(clinicsTable.id, clinicId))
    .limit(1);
  return clinic?.ownerId === userId;
}

async function requireOwnerLevel(req: any, res: any): Promise<boolean> {
  if (canAccessFinance(req.authUser?.role)) return true;
  if (await isFounder(String(req.params.clinicId), req.authUser!.id)) return true;
  res.status(403).json({ error: "Only clinic management can manage prices" });
  return false;
}

router.get("/", async (req: any, res) => {
  if (!(await requireOwnerLevel(req, res))) return;
  const clinicId = String(req.params.clinicId);
  const rows = await db
    .select()
    .from(clinicVisitPricesTable)
    .where(eq(clinicVisitPricesTable.clinicId, clinicId))
    .orderBy(desc(clinicVisitPricesTable.effectiveFrom));
  return res.json(rows);
});

router.get("/resolve", async (req: any, res) => {
  const clinicId = String(req.params.clinicId);
  const visitType = typeof req.query.visitType === "string" ? req.query.visitType : "";
  const doctorId = typeof req.query.doctorId === "string" && req.query.doctorId ? req.query.doctorId : null;
  if (!visitType) return res.status(400).json({ error: "visitType is required" });
  const price = await resolveVisitPrice(clinicId, visitType, doctorId);
  if (!price) return res.json({ configured: false, price: null });
  return res.json({ configured: true, price });
});

router.post("/", async (req: any, res) => {
  if (!(await requireOwnerLevel(req, res))) return;
  const clinicId = String(req.params.clinicId);
  const visitType = typeof req.body?.visitType === "string" ? req.body.visitType.trim() : "";
  const doctorId = typeof req.body?.doctorId === "string" && req.body.doctorId ? req.body.doctorId : null;
  const amountNum = Number(req.body?.amount);
  const currency = typeof req.body?.currency === "string" && req.body.currency.trim()
    ? req.body.currency.trim().toUpperCase().slice(0, 3)
    : "EGP";
  const effectiveFrom = req.body?.effectiveFrom ? new Date(req.body.effectiveFrom) : new Date();
  if (!visitType) return res.status(400).json({ error: "visitType is required" });
  if (!Number.isFinite(amountNum) || amountNum < 0) {
    return res.status(400).json({ error: "A valid non-negative amount is required" });
  }
  if (Number.isNaN(effectiveFrom.getTime())) {
    return res.status(400).json({ error: "effectiveFrom is not a valid date" });
  }

  const amount = amountNum.toFixed(2);
  const id = randomUUID();
  try {
    await db.insert(clinicVisitPricesTable).values({
      id,
      clinicId,
      visitType,
      doctorId,
      amount,
      currency,
      effectiveFrom,
      createdBy: req.authUser!.id,
    });
  } catch (err: any) {
    if (String(err?.code) === "23505") {
      return res.status(409).json({ error: "A price with the same visit type, doctor and effective time already exists" });
    }
    throw err;
  }

  // Re-price open visits that were queued before this price existed. Only
  // live queue state changes; cash transaction history is never rewritten.
  if (effectiveFrom.getTime() <= Date.now()) {
    const waiting = await db
      .select({
        id: patientsTable.id,
        assignedDoctorId: patientsTable.assignedDoctorId,
        activeAppointmentId: patientsTable.activeAppointmentId,
      })
      .from(patientsTable)
      .where(
        and(
          eq(patientsTable.clinicId, clinicId),
          inArray(patientsTable.status, ["waiting", "in-progress"]),
          eq(patientsTable.paymentStatus, "price_not_configured"),
          eq(patientsTable.visitType, visitType),
        ),
      );
    for (const p of waiting) {
      const price = await resolveVisitPrice(clinicId, visitType, p.assignedDoctorId ?? null);
      if (!price || price.id !== id) continue; // a different row now wins
      await db
        .update(patientsTable)
        .set({ paymentStatus: "unpaid", paymentAmount: price.amount })
        .where(and(eq(patientsTable.id, p.id), eq(patientsTable.paymentStatus, "price_not_configured")));
      if (p.activeAppointmentId) {
        await db
          .update(appointmentsTable)
          .set({ fee: price.amount, priceId: price.id })
          .where(eq(appointmentsTable.id, p.activeAppointmentId));
      }
    }
  }

  const [row] = await db
    .select()
    .from(clinicVisitPricesTable)
    .where(eq(clinicVisitPricesTable.id, id))
    .limit(1);
  return res.status(201).json(row);
});

export default router;
