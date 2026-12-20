import { Router } from "express";
import { eq } from "drizzle-orm";
import { db, clinicsTable, usersTable, subscriptionsTable, patientsTable, appointmentsTable, financesTable, systemSettingsTable, promoCodesTable } from "@workspace/db";
import { UpdateClinicBody } from "@workspace/api-zod";
import { randomUUID } from "crypto";
import { requireAuth, requireRole, requireActiveClinic, requireFinanceAccess } from "../middlewares/auth.js";
import { dashboardForRole } from "../lib/access-policy.js";
import { calculateSubscriptionPrice } from "../lib/subscription-pricing.js";
import type { Request, Response, NextFunction } from "express";

const router = Router();

router.use(requireAuth);

// After requireAuth resolves req.authUser, ensure the user can only access
// their own clinic (superadmins may access any clinic).
router.param("clinicId", (req: Request, res: Response, next: NextFunction) => {
  const { clinicId } = req.params;
  const user = req.authUser!;
  if (user.clinicId !== clinicId && user.role !== "superadmin") {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  next();
});

function serializeClinic(clinic: typeof clinicsTable.$inferSelect) {
  return {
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
  };
}

router.get("/:clinicId", async (req, res) => {
  const { clinicId } = req.params;
  const clinics = await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1);
  const clinic = clinics[0];
  if (!clinic) return res.status(404).json({ error: "Clinic not found" });

  // Auto-update trial expiry
  if (clinic.subscriptionStatus === "trial" && clinic.trialEndDate && new Date() > clinic.trialEndDate) {
    await db.update(clinicsTable).set({ subscriptionStatus: "expired" }).where(eq(clinicsTable.id, clinicId));
    clinic.subscriptionStatus = "expired";
  }

  return res.json(serializeClinic(clinic));
});

// Clinic identity and subscription requests: clinic admins, the clinic's founding owner
// (clinics.owner_id, the authoritative ownership record), and superadmin. Other doctors
// added to the team keep clinical access only.
async function requireClinicManager(req: Request, res: Response, next: NextFunction) {
  const user = req.authUser!;
  if (user.role === "superadmin") return next();
  const clinicId = String(req.params.clinicId ?? "");
  if (user.clinicId !== clinicId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  if (user.role === "admin") return next();
  const clinic = (await db.select({ ownerId: clinicsTable.ownerId }).from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1))[0];
  if (clinic && clinic.ownerId === user.id) return next();
  res.status(403).json({ error: "Forbidden" });
}
router.patch("/:clinicId", requireClinicManager);
router.post("/:clinicId/subscription", requireClinicManager);

router.patch("/:clinicId", async (req, res) => {
  const { clinicId } = req.params;
  const parsed = UpdateClinicBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  }

  const existing = (await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1))[0];
  if (!existing) return res.status(404).json({ error: "Clinic not found" });

  const patch: Partial<typeof clinicsTable.$inferInsert> = {};
  if (parsed.data.name !== undefined) patch.name = parsed.data.name.trim();
  if (parsed.data.phone !== undefined) {
    const v = parsed.data.phone === null ? null : parsed.data.phone.trim();
    patch.phone = v && v.length > 0 ? v : null;
  }
  if (parsed.data.address !== undefined) {
    const v = parsed.data.address === null ? null : parsed.data.address.trim();
    patch.address = v && v.length > 0 ? v : null;
  }

  if (Object.keys(patch).length === 0) {
    return res.json(serializeClinic(existing));
  }

  await db.update(clinicsTable).set(patch).where(eq(clinicsTable.id, clinicId));
  const updated = (await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1))[0];
  return res.json(serializeClinic(updated));
});

router.get("/:clinicId/subscription", async (req, res) => {
  const { clinicId } = req.params;
  const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.clinicId, clinicId)).limit(1);
  const sub = subs[0];
  if (!sub) return res.status(404).json({ error: "No subscription found" });

  return res.json({
    id: sub.id,
    clinicId: sub.clinicId,
    planType: sub.planType,
    startDate: sub.startDate.toISOString(),
    endDate: sub.endDate.toISOString(),
    paymentStatus: sub.paymentStatus,
    amount: parseFloat(sub.amount ?? "0"),
    createdAt: sub.createdAt.toISOString(),
  });
});

router.post("/:clinicId/subscription", async (req, res) => {
  const { clinicId } = req.params;
  const body = req.body as any;
  const planType = body.planType;
  const billingPeriod = body.billingPeriod === "annual" ? "annual" : "monthly";
  if (!planType || !["basic", "premium"].includes(planType)) {
    return res.status(400).json({ error: "A valid subscription plan is required" });
  }
  // The server is the only pricing authority: ignore any client-sent amount.
  // Annual billing is 12 months of access priced at 10 monthly payments.
  const priceRow = (await db.select().from(systemSettingsTable).where(eq(systemSettingsTable.id, "global")).limit(1))[0];
  const promoCode = typeof body.promoCode === "string" ? body.promoCode.trim().toUpperCase() : "";
  let promoDiscountPercent = 0;
  if (promoCode) {
    const promo = (await db.select().from(promoCodesTable).where(eq(promoCodesTable.code, promoCode)).limit(1))[0];
    if (!promo || !promo.active || (promo.expiresAt && promo.expiresAt <= new Date())) {
      return res.status(400).json({ error: "Promo code is not valid" });
    }
    promoDiscountPercent = promo.discountPercent;
  }
  let priced;
  try {
    priced = calculateSubscriptionPrice({
      planType,
      billingPeriod,
      durationMonths: parseInt(body.durationMonths) || 1,
      basicMonthlyPrice: priceRow?.basicMonthlyPrice,
      premiumMonthlyPrice: priceRow?.premiumMonthlyPrice,
      promoDiscountPercent,
    });
  } catch (error: any) {
    return res.status(400).json({ error: error.message });
  }
  const { durationMonths, amount } = priced;
  const paymentProof = typeof body.paymentProof === "string" ? body.paymentProof : null;
  const transactionReference = typeof body.transactionReference === "string" ? body.transactionReference.trim() : null;

  if (paymentProof) {
    const imageDataUrl = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
    if (!imageDataUrl.test(paymentProof)) {
      return res.status(400).json({ error: "Receipt must be a JPG, PNG, or WebP image" });
    }
    if (paymentProof.length > 1_400_000) {
      return res.status(413).json({ error: "Receipt image is too large (max 1 MB)" });
    }
  } else {
    return res.status(400).json({ error: "Payment receipt image is required" });
  }

  const startDate = new Date();
  const endDate = new Date();
  endDate.setMonth(endDate.getMonth() + durationMonths);

  const subId = randomUUID();
  await db.insert(subscriptionsTable).values({
    id: subId,
    clinicId,
    planType,
    billingPeriod,
    durationMonths: durationMonths.toString(),
    startDate,
    endDate,
    paymentStatus: "pending",
    amount: amount.toString(),
    paymentProof,
    transactionReference: transactionReference || null,
  });

  // Update clinic subscription plan
  await db.update(clinicsTable).set({ subscriptionPlan: planType }).where(eq(clinicsTable.id, clinicId));

  const sub = (await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.id, subId)).limit(1))[0];
  return res.status(201).json({
    id: sub.id,
    clinicId: sub.clinicId,
    planType: sub.planType,
    billingPeriod: sub.billingPeriod,
    durationMonths: sub.durationMonths,
    startDate: sub.startDate.toISOString(),
    endDate: sub.endDate.toISOString(),
    paymentStatus: sub.paymentStatus,
    amount: parseFloat(sub.amount ?? "0"),
    createdAt: sub.createdAt.toISOString(),
  });
});

// Clinic data stays closed until the clinic is activated; finance summary is finance-roles only.
router.use("/:clinicId/dashboard", requireActiveClinic);
router.use("/:clinicId/appointments/today", requireActiveClinic);
router.use("/:clinicId/appointments/tomorrow", requireActiveClinic);
router.use("/:clinicId/finances/summary", requireActiveClinic, requireFinanceAccess);

router.get("/:clinicId/dashboard", async (req, res) => {
  const { clinicId } = req.params;

  const clinic = (await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1))[0];
  if (!clinic) return res.status(404).json({ error: "Clinic not found" });

  const patients = await db.select().from(patientsTable).where(eq(patientsTable.clinicId, clinicId));
  const appointments = await db.select().from(appointmentsTable).where(eq(appointmentsTable.clinicId, clinicId));
  const finances = await db.select().from(financesTable).where(eq(financesTable.clinicId, clinicId));

  const now = new Date();
  const today = now.toISOString().split("T")[0];
  const firstOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const totalPatients = patients.length;
  const newPatientsThisMonth = patients.filter(p => p.createdAt >= firstOfMonth).length;
  const todayAppointments = appointments.filter(a => a.date === today).length;
  const completedAppointments = appointments.filter(a => a.status === "completed").length;
  const upcomingAppointments = appointments.filter(a => a.status === "scheduled" && a.date >= today).length;

  const monthlyIncome = finances
    .filter(f => f.type === "income" && new Date(f.date) >= firstOfMonth)
    .reduce((sum, f) => sum + parseFloat(f.amount), 0);
  const monthlyExpenses = finances
    .filter(f => f.type === "expense" && new Date(f.date) >= firstOfMonth)
    .reduce((sum, f) => sum + parseFloat(f.amount), 0);

  let trialDaysLeft: number | null = null;
  if (clinic.subscriptionStatus === "trial" && clinic.trialEndDate) {
    trialDaysLeft = Math.max(0, Math.ceil((clinic.trialEndDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
  }

  // Revenue and expenses are finance data: only finance roles get real values.
  return res.json(dashboardForRole({
    totalPatients,
    newPatientsThisMonth,
    todayAppointments,
    completedAppointments,
    monthlyRevenue: monthlyIncome,
    monthlyExpenses,
    upcomingAppointments,
    subscriptionStatus: clinic.subscriptionStatus,
    trialDaysLeft,
  }, req.authUser!.id === clinic.ownerId ? "admin" : req.authUser!.role));
});

router.get("/:clinicId/appointments/today", async (req, res) => {
  const { clinicId } = req.params;
  const today = new Date().toISOString().split("T")[0];
  const [appointments, patients] = await Promise.all([
    db.select().from(appointmentsTable).where(eq(appointmentsTable.clinicId, clinicId)),
    db.select({ id: patientsTable.id, visitType: patientsTable.visitType })
      .from(patientsTable)
      .where(eq(patientsTable.clinicId, clinicId)),
  ]);
  const visitTypeById = new Map(patients.map(p => [p.id, p.visitType ?? null]));

  const todayAppts = appointments.filter(a => a.date === today);
  return res.json(todayAppts.map(a => ({
    id: a.id, clinicId: a.clinicId, patientId: a.patientId, patientName: a.patientName,
    patientVisitType: visitTypeById.get(a.patientId) ?? null,
    date: a.date, time: a.time, status: a.status, type: a.type, notes: a.notes,
    fee: a.fee ? parseFloat(a.fee) : null, createdAt: a.createdAt.toISOString(),
  })));
});

// Tomorrow's scheduled appointments — for WhatsApp reminder workflow.
// Includes patient phone (joined client-side here for simplicity) so the UI
// can deep-link to wa.me without a second round-trip.
router.get("/:clinicId/appointments/tomorrow", async (req, res) => {
  const { clinicId } = req.params;
  const tomorrowDate = new Date();
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  const tomorrow = tomorrowDate.toISOString().split("T")[0];

  const [appointments, patients] = await Promise.all([
    db.select().from(appointmentsTable).where(eq(appointmentsTable.clinicId, clinicId)),
    db.select().from(patientsTable).where(eq(patientsTable.clinicId, clinicId)),
  ]);

  const phoneById = new Map(patients.map(p => [p.id, p.phone]));
  const list = appointments
    .filter(a => a.date === tomorrow && a.status === "scheduled")
    .sort((a, b) => a.time.localeCompare(b.time))
    .map(a => ({
      id: a.id, clinicId: a.clinicId, patientId: a.patientId,
      patientName: a.patientName, patientPhone: phoneById.get(a.patientId) ?? null,
      date: a.date, time: a.time, status: a.status, type: a.type,
    }));

  return res.json(list);
});

router.get("/:clinicId/finances/summary", async (req, res) => {
  const { clinicId } = req.params;
  const year = parseInt(req.query.year as string) || new Date().getFullYear();

  const finances = await db.select().from(financesTable).where(eq(financesTable.clinicId, clinicId));
  const yearFinances = finances.filter(f => new Date(f.date).getFullYear() === year);

  const totalIncome = yearFinances.filter(f => f.type === "income").reduce((s, f) => s + parseFloat(f.amount), 0);
  const totalExpense = yearFinances.filter(f => f.type === "expense").reduce((s, f) => s + parseFloat(f.amount), 0);
  const netProfit = totalIncome - totalExpense;

  const monthlyBreakdown = Array.from({ length: 12 }, (_, i) => {
    const monthFinances = yearFinances.filter(f => new Date(f.date).getMonth() === i);
    return {
      month: i + 1,
      income: monthFinances.filter(f => f.type === "income").reduce((s, f) => s + parseFloat(f.amount), 0),
      expense: monthFinances.filter(f => f.type === "expense").reduce((s, f) => s + parseFloat(f.amount), 0),
    };
  });

  return res.json({ totalIncome, totalExpense, netProfit, monthlyBreakdown });
});

export default router;
