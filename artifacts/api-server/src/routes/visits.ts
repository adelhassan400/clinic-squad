import { Router } from "express";
import { z } from "zod";
import { db } from "@workspace/db";
import { requireAuth, requireClinicAccess } from "../middlewares/auth.js";
import { VisitService, visitGateEnabled } from "../services/visit.service.js";
import { VisitGateError } from "../lib/visit-gate.js";

/**
 * Visit endpoints (PR B): money, waivers and the queue gate.
 *
 * Every route here is closed while `VISITS_GATE_ENABLED` is off, so deploying
 * this PR changes nothing until the flag is switched on for the pilot clinic.
 */

const router = Router({ mergeParams: true });
// requireAuth carries the support-session read-only guard (and the escalated
// write audit) that requireClinicAccess alone does not: money and waivers are
// never writable from a read-only support session.
router.use(requireAuth, requireClinicAccess);

router.use((req: any, res, next) => {
  if (!visitGateEnabled()) {
    return res.status(404).json({ error: "Visits are not enabled", code: "visits_disabled" });
  }
  return next();
});

function actorOf(req: any) {
  return {
    id: req.authUser?.id,
    role: req.authUser?.role,
    // Waiving and voiding are the owner's own actions; a support session may
    // not perform them, escalated or not (Adel, Dec 11 2026).
    supportSession: !!req.authUser?.impersonation,
  };
}

function fail(res: any, error: unknown) {
  if (error instanceof VisitGateError) {
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  const message = error instanceof Error ? error.message : "Unexpected error";
  return res.status(400).json({ error: message });
}

const PaymentBody = z.object({
  // A recorded payment is money in: it must be a positive amount. Waiving a
  // visit is a separate action, so zero and negatives are never valid here.
  amount: z.number().positive(),
  method: z.string().max(40).optional(),
  reference: z.string().max(120).nullish(),
});

const WaiverBody = z.object({
  reason: z.string(),
  queue: z.boolean().optional(),
});

const ReasonBody = z.object({ reason: z.string() });

router.get("/:visitId", async (req: any, res) => {
  try {
    const visit = await VisitService.getVisit(req.params.clinicId, req.params.visitId);
    return res.json(visit);
  } catch (error) {
    return fail(res, error);
  }
});

router.post("/:visitId/payments", async (req: any, res) => {
  const parsed = PaymentBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payment", code: "invalid_amount" });
  }
  try {
    const cash = await db.transaction((tx: any) =>
      VisitService.recordPayment(tx, {
        clinicId: req.params.clinicId,
        visitId: req.params.visitId,
        amount: parsed.data.amount,
        method: parsed.data.method,
        reference: parsed.data.reference,
        actor: actorOf(req),
      }),
    );
    return res.status(201).json(cash);
  } catch (error) {
    return fail(res, error);
  }
});

router.post("/:visitId/payments/void", async (req: any, res) => {
  const parsed = ReasonBody.safeParse(req.body ?? {});
  try {
    const cash = await db.transaction((tx: any) =>
      VisitService.voidPayment(tx, {
        clinicId: req.params.clinicId,
        visitId: req.params.visitId,
        reason: parsed.success ? parsed.data.reason : null,
        actor: actorOf(req),
      }),
    );
    return res.json(cash);
  } catch (error) {
    return fail(res, error);
  }
});

router.post("/:visitId/waivers", async (req: any, res) => {
  const parsed = WaiverBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid waiver", code: "invalid_reason" });
  }
  try {
    const waiver = await db.transaction((tx: any) =>
      VisitService.createWaiver(tx, {
        clinicId: req.params.clinicId,
        visitId: req.params.visitId,
        reason: parsed.data.reason,
        queue: parsed.data.queue,
        actor: actorOf(req),
      }),
    );
    return res.status(201).json(waiver);
  } catch (error) {
    return fail(res, error);
  }
});

router.post("/:visitId/waivers/:waiverId/revoke", async (req: any, res) => {
  const parsed = ReasonBody.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "A revoke reason is required", code: "invalid_reason" });
  }
  try {
    const waiver = await db.transaction((tx: any) =>
      VisitService.revokeWaiver(tx, {
        clinicId: req.params.clinicId,
        visitId: req.params.visitId,
        waiverId: req.params.waiverId,
        reason: parsed.data.reason,
        actor: actorOf(req),
      }),
    );
    return res.json(waiver);
  } catch (error) {
    return fail(res, error);
  }
});

router.post("/:visitId/queue", async (req: any, res) => {
  try {
    const visit = await db.transaction(async (tx: any) => {
      const current = await VisitService.getVisit(req.params.clinicId, req.params.visitId);
      const gate = await VisitService.checkQueueCondition(tx, {
        visitId: req.params.visitId,
        paymentStatus: current.condition.activeWaiver ? "free" : "unpaid",
      });
      if (!gate.ok) throw gate.error;
      return VisitService.queueVisit(tx, {
        clinicId: req.params.clinicId,
        visitId: req.params.visitId,
        actor: actorOf(req),
      });
    });
    return res.json(visit);
  } catch (error) {
    return fail(res, error);
  }
});

export default router;
