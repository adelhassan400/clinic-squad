import { Router } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { CreateAppointmentBody, UpdateAppointmentBody } from "@workspace/api-zod";
import { db, appointmentsTable, cashTransactionsTable, patientsTable, visitsTable } from "@workspace/db";
import { requireClinicAccess, isClinicFounder } from "../middlewares/auth.js";
import { AppointmentService } from "../services/appointment.service.js";

const router = Router({ mergeParams: true });
router.use(requireClinicAccess);

// Fields that decide when the visit happens and what it costs. Once money has
// been recorded for the appointment's visit, none of them may be rewritten:
// that would change the meaning of a ledger row that was already collected.
const SCHEDULE_FIELDS = ["date", "time", "fee", "doctorId", "serviceId", "durationMinutes"] as const;

function isOwnerLevel(role: string | null | undefined, founder: boolean): boolean {
  return founder || role === "admin" || role === "superadmin";
}

/**
 * True when a payment has been recorded for the visit this appointment opened,
 * either through the visit ledger (cash row marked paid) or, for older rows
 * with no visit, through the patient record the appointment points at.
 */
async function appointmentHasRecordedPayment(clinicId: string, appointmentId: string): Promise<boolean> {
  const visits = await db
    .select({ id: visitsTable.id })
    .from(visitsTable)
    .where(and(eq(visitsTable.clinicId, clinicId), eq(visitsTable.appointmentId, appointmentId)));

  if (visits.length) {
    const paid = await db
      .select({ id: cashTransactionsTable.id })
      .from(cashTransactionsTable)
      .where(
        and(
          eq(cashTransactionsTable.clinicId, clinicId),
          inArray(cashTransactionsTable.visitId, visits.map((v) => v.id)),
          eq(cashTransactionsTable.status, "paid"),
        ),
      )
      .limit(1);
    if (paid.length) return true;
  }

  const legacy = await db
    .select({ id: patientsTable.id })
    .from(patientsTable)
    .where(
      and(
        eq(patientsTable.clinicId, clinicId),
        eq(patientsTable.activeAppointmentId, appointmentId),
        eq(patientsTable.paymentStatus, "paid"),
      ),
    )
    .limit(1);
  return legacy.length > 0;
}

router.get("/", async (req: any, res) => {
  try {
    const { clinicId } = req.params;
    const filters = {
      date: req.query.date as string,
      status: req.query.status as string,
      page: parseInt(req.query.page as string) || 1,
      limit: parseInt(req.query.limit as string) || 20,
    };

    const result = await AppointmentService.listAppointments(clinicId, filters);
    return res.json(result);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

router.post("/", async (req: any, res) => {
  const { clinicId } = req.params;
  const parsed = CreateAppointmentBody.safeParse(req.body);
  
  if (!parsed.success) {
    return res.status(400).json({ 
      error: "Invalid input", 
      details: parsed.error.issues 
    });
  }

  try {
    const recoveryFields = {
      doctorId: typeof req.body?.doctorId === "string" ? req.body.doctorId : null,
      serviceId: typeof req.body?.serviceId === "string" ? req.body.serviceId : null,
      durationMinutes:
        Number.isInteger(req.body?.durationMinutes) && req.body.durationMinutes >= 5 && req.body.durationMinutes <= 480
          ? req.body.durationMinutes
          : null,
    };
    const appointment = await AppointmentService.createAppointment(clinicId, { ...(parsed.data as any), ...recoveryFields });
    return res.status(201).json(appointment);
  } catch (error: any) {
    if (error.message === "Patient not found") {
      return res.status(404).json({ error: error.message });
    }
    return res.status(500).json({ error: error.message });
  }
});

router.put("/:appointmentId", async (req: any, res) => {
  const { clinicId, appointmentId } = req.params;
  const parsed = UpdateAppointmentBody.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid input" });
  }

  try {
    const existing = (
      await db
        .select({ id: appointmentsTable.id })
        .from(appointmentsTable)
        .where(and(eq(appointmentsTable.id, appointmentId), eq(appointmentsTable.clinicId, clinicId)))
        .limit(1)
    )[0];
    if (!existing) {
      return res.status(404).json({ error: "Appointment not found" });
    }

    const touchesSchedule = SCHEDULE_FIELDS.some((field) => (parsed.data as any)[field] !== undefined || req.body?.[field] !== undefined);

    // A paid visit is closed to schedule and fee edits for every role. The
    // money that was collected belongs to the visit as it stands; changing the
    // time or the fee afterwards would silently rewrite what was paid for.
    if (touchesSchedule && (await appointmentHasRecordedPayment(clinicId, appointmentId))) {
      return res.status(409).json({
        error: "This appointment has a recorded payment, so its date, time and fee can no longer be changed.",
        code: "appointment_paid_immutable",
      });
    }

    // The fee is money, so changing it is owner-level, the same rule the price
    // list follows.
    if (parsed.data.fee !== undefined) {
      const founder = await isClinicFounder(req.authUser!);
      if (!isOwnerLevel(req.authUser?.role, founder)) {
        return res.status(403).json({
          error: "Only the clinic owner can change an appointment fee.",
          code: "fee_requires_owner",
        });
      }
    }

    const recoveryUpdates: Record<string, any> = {};
    for (const field of ["doctorId", "serviceId", "cancellationReason"]) {
      if (req.body?.[field] !== undefined) recoveryUpdates[field] = req.body[field];
    }
    if (req.body?.durationMinutes !== undefined) {
      if (!Number.isInteger(req.body.durationMinutes) || req.body.durationMinutes < 5 || req.body.durationMinutes > 480) {
        return res.status(400).json({ error: "Invalid durationMinutes" });
      }
      recoveryUpdates.durationMinutes = req.body.durationMinutes;
    }
    const appointment = await AppointmentService.updateAppointment(clinicId, appointmentId, {
      ...(parsed.data as any),
      ...recoveryUpdates,
    });
    return res.json(appointment);
  } catch (error: any) {
    if (error.message === "Appointment not found") {
      return res.status(404).json({ error: error.message });
    }
    if (error.code === "appointment_not_cancellable") {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    return res.status(500).json({ error: error.message });
  }
});

router.delete("/:appointmentId", async (req: any, res) => {
  try {
    const { clinicId, appointmentId } = req.params;
    await AppointmentService.deleteAppointment(clinicId, appointmentId);
    return res.status(204).send();
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
});

export default router;
