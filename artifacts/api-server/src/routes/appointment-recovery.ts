import { Router } from "express";
import { z } from "zod";
import { requireClinicAccess, isClinicFounder } from "../middlewares/auth.js";
import {
  canManageRecoverySettings,
  canOperateRecovery,
} from "../lib/appointment-recovery-policy.js";
import { AppointmentRecoveryService } from "../services/appointment-recovery.service.js";
import {
  parseMetaWhatsappWebhook,
  verifyMetaWebhookChallenge,
  verifyWebhookSecret,
  verifyWebhookSignature,
} from "../services/whatsapp-provider.js";

const settingsSchema = z.object({
  enabled: z.boolean().optional(),
  confirmationLeadHours: z.number().int().min(1).max(168).optional(),
  finalReminderLeadHours: z.number().int().min(0).max(72).optional(),
  offerHoldMinutes: z.number().int().min(5).max(1440).optional(),
  quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  whatsappSenderId: z.string().max(120).nullable().optional(),
  whatsappProvider: z.enum(["disabled", "meta"]).optional(),
});

const serviceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  durationMinutes: z.number().int().min(5).max(480).optional(),
  defaultFee: z.number().min(0).nullable().optional(),
  recallAfterDays: z.number().int().min(1).max(730).nullable().optional(),
  active: z.boolean().optional(),
});

const waitlistSchema = z.object({
  patientId: z.string().min(1),
  doctorId: z.string().nullable().optional(),
  serviceId: z.string().nullable().optional(),
  durationMinutes: z.number().int().min(5).max(480).optional(),
  earliestDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  latestDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  preferredTimeFrom: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  preferredTimeTo: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
  acceptsSameDay: z.boolean().optional(),
  priority: z.number().int().min(-100).max(100).optional(),
  notes: z.string().max(500).nullable().optional(),
});

const waitlistUpdateSchema = waitlistSchema.partial().omit({ patientId: true }).extend({
  status: z.enum(["waiting", "paused", "offered", "booked", "cancelled"]).optional(),
});

function errorResponse(res: any, error: any) {
  const message = error?.message ?? "Unexpected error";
  if (/not found/i.test(message)) return res.status(404).json({ error: message });
  return res.status(500).json({ error: message });
}

async function requireSettingsRole(req: any, res: any, next: any) {
  const founder = req.authUser ? await isClinicFounder(req.authUser) : false;
  if (!canManageRecoverySettings(req.authUser?.role, founder)) {
    return res.status(403).json({ error: "Forbidden", code: "recovery_settings_forbidden" });
  }
  return next();
}

async function requireRecoveryEntitlement(req: any, res: any, next: any) {
  if (req.authUser?.role === "superadmin") return next();
  const entitlement = await AppointmentRecoveryService.entitlement(req.params.clinicId);
  if (!entitlement.entitled) {
    return res.status(403).json({
      error: "Appointment Recovery is included in Premium. Upgrade to Premium to use it.",
      code: "appointment_recovery_premium_required",
      ...entitlement,
    });
  }
  return next();
}

async function requireOperatorRole(req: any, res: any, next: any) {
  const founder = req.authUser ? await isClinicFounder(req.authUser) : false;
  if (!canOperateRecovery(req.authUser?.role, founder)) {
    return res.status(403).json({ error: "Forbidden", code: "recovery_operator_forbidden" });
  }
  return next();
}

export const appointmentRecoveryRouter = Router({ mergeParams: true });
appointmentRecoveryRouter.use(requireClinicAccess);

// Settings are readable by operators so the UI can hide itself when disabled;
// only owner/admin/manager can change them.
appointmentRecoveryRouter.get("/settings", requireOperatorRole, async (req: any, res) => {
  try {
    const settings: any = await AppointmentRecoveryService.getSettings(req.params.clinicId);
    const entitlement = await AppointmentRecoveryService.entitlement(req.params.clinicId);
    settings.entitled = req.authUser?.role === "superadmin" || entitlement.entitled;
    settings.subscriptionStatus = entitlement.subscriptionStatus;
    settings.monthlyUtilityLimit = entitlement.monthlyUtilityLimit;
    settings.overagePriceEgp = entitlement.overagePriceEgp;
    if (!settings.entitled) settings.enabled = false;
    if (req.authUser?.role !== "superadmin") {
      delete settings.whatsappProvider;
      delete settings.whatsappSenderId;
    }
    return res.json(settings);
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.put("/settings", requireSettingsRole, requireRecoveryEntitlement, async (req: any, res) => {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  try {
    const current = await AppointmentRecoveryService.getSettings(req.params.clinicId);
    const patch: any = { ...parsed.data };
    if (req.authUser?.role !== "superadmin") {
      delete patch.whatsappProvider;
      delete patch.whatsappSenderId;
    }
    const updated: any = await AppointmentRecoveryService.updateSettings(req.params.clinicId, {
      ...current,
      ...patch,
    });
    const entitlement = await AppointmentRecoveryService.entitlement(req.params.clinicId);
    updated.entitled = req.authUser?.role === "superadmin" || entitlement.entitled;
    updated.subscriptionStatus = entitlement.subscriptionStatus;
    updated.monthlyUtilityLimit = entitlement.monthlyUtilityLimit;
    updated.overagePriceEgp = entitlement.overagePriceEgp;
    if (req.authUser?.role !== "superadmin") {
      delete updated.whatsappProvider;
      delete updated.whatsappSenderId;
    }
    return res.json(updated);
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.get("/services", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  try {
    return res.json({ data: await AppointmentRecoveryService.listServices(req.params.clinicId) });
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.post("/services", requireSettingsRole, requireRecoveryEntitlement, async (req: any, res) => {
  const parsed = serviceSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  try {
    return res.status(201).json(await AppointmentRecoveryService.createService(req.params.clinicId, parsed.data));
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.put("/services/:serviceId", requireSettingsRole, requireRecoveryEntitlement, async (req: any, res) => {
  const parsed = serviceSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  try {
    return res.json(
      await AppointmentRecoveryService.updateService(req.params.clinicId, req.params.serviceId, parsed.data),
    );
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.get("/waitlist", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  try {
    return res.json({
      data: await AppointmentRecoveryService.listWaitlist(
        req.params.clinicId,
        typeof req.query.status === "string" ? req.query.status : undefined,
      ),
    });
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.post("/waitlist", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  const parsed = waitlistSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  try {
    return res
      .status(201)
      .json(await AppointmentRecoveryService.createWaitlistEntry(req.params.clinicId, req.authUser.id, parsed.data));
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.put("/waitlist/:entryId", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  const parsed = waitlistUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
  try {
    return res.json(
      await AppointmentRecoveryService.updateWaitlistEntry(req.params.clinicId, req.params.entryId, parsed.data),
    );
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.delete("/waitlist/:entryId", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  try {
    await AppointmentRecoveryService.deleteWaitlistEntry(req.params.clinicId, req.params.entryId);
    return res.status(204).send();
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.get("/tasks", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  try {
    return res.json({
      data: await AppointmentRecoveryService.listTasks(
        req.params.clinicId,
        typeof req.query.status === "string" ? req.query.status : "pending",
      ),
    });
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.post("/tasks/:taskId/complete", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  try {
    return res.json(await AppointmentRecoveryService.updateTask(req.params.clinicId, req.params.taskId, "completed"));
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.post("/tasks/:taskId/cancel", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  try {
    return res.json(await AppointmentRecoveryService.updateTask(req.params.clinicId, req.params.taskId, "cancelled"));
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.post("/process-due", requireSettingsRole, requireRecoveryEntitlement, async (req: any, res) => {
  try {
    return res.json(await AppointmentRecoveryService.processDueTasks(req.params.clinicId));
  } catch (error) {
    return errorResponse(res, error);
  }
});

appointmentRecoveryRouter.get("/metrics", requireOperatorRole, requireRecoveryEntitlement, async (req: any, res) => {
  try {
    return res.json(
      await AppointmentRecoveryService.metrics(
        req.params.clinicId,
        typeof req.query.from === "string" ? req.query.from : undefined,
        typeof req.query.to === "string" ? req.query.to : undefined,
      ),
    );
  } catch (error) {
    return errorResponse(res, error);
  }
});

const webhookSchema = z.object({
  clinicId: z.string().min(1),
  provider: z.string().max(60).optional(),
  providerMessageId: z.string().min(1).max(200),
  patientId: z.string().nullable().optional(),
  appointmentId: z.string().nullable().optional(),
  slotOfferId: z.string().nullable().optional(),
  action: z.string().max(80).nullable().optional(),
  text: z.string().max(1000).nullable().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

export const whatsappWebhookRouter = Router();

whatsappWebhookRouter.get("/", (req: any, res) => {
  const challenge = verifyMetaWebhookChallenge(req.query ?? {});
  if (challenge === null) return res.status(403).send("Forbidden");
  return res.status(200).send(challenge);
});

whatsappWebhookRouter.post("/", async (req: any, res) => {
  const rawBody = typeof req.rawBody === "string" ? req.rawBody : JSON.stringify(req.body ?? {});
  const authorized =
    verifyWebhookSecret(req.headers["x-whatsapp-webhook-secret"]) ||
    verifyWebhookSignature(rawBody, req.headers["x-hub-signature-256"]);
  if (!authorized) {
    return res.status(401).json({ error: "Invalid webhook signature" });
  }
  try {
    if (req.body?.object === "whatsapp_business_account" || Array.isArray(req.body?.entry)) {
      const results = [];
      for (const event of parseMetaWhatsappWebhook(req.body)) {
        results.push(await AppointmentRecoveryService.processMetaWebhookEvent(event));
      }
      return res.json({ received: true, results });
    }
    const parsed = webhookSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid input", details: parsed.error.issues });
    return res.json(await AppointmentRecoveryService.processWebhook(parsed.data));
  } catch (error) {
    return errorResponse(res, error);
  }
});

export const appointmentRecoverySchedulerRouter = Router();

appointmentRecoverySchedulerRouter.post("/process-due", async (req: any, res) => {
  const expected = process.env.WHATSAPP_SCHEDULER_SECRET ?? process.env.CRON_SECRET;
  const provided =
    req.headers["x-scheduler-secret"] ??
    String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  if (!expected || provided !== expected) {
    return res.status(401).json({ error: "Invalid scheduler secret" });
  }
  try {
    return res.json(await AppointmentRecoveryService.processAllDueTasks());
  } catch (error) {
    return errorResponse(res, error);
  }
});
