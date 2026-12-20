import { Router } from "express";
import { z } from "zod";
import { CreatePatientBody, PatchPatientBody } from "@workspace/api-zod";
import { requireClinicAccess, requireRole } from "../middlewares/auth.js";
import { PatientService } from "../services/patient.service.js";
import { isMedicalRedactedRole, redactPatientForRole } from "../lib/access-policy.js";
import { VisitGateError } from "../lib/visit-gate.js";
import { VisitService, visitGateEnabled } from "../services/visit.service.js";

const router = Router({ mergeParams: true });
router.use(requireClinicAccess);

// A non-physician manager handles booking data only: writing medical fields is refused.
const MANAGER_BLOCKED_WRITE_FIELDS = ["diagnosis", "clinicalNotes", "chronicConditions", "allergies", "bloodType", "notes"];
router.use((req: any, res, next) => {
  if (
    req.authUser?.role === "manager" &&
    ["POST", "PUT", "PATCH"].includes(req.method) &&
    req.body &&
    typeof req.body === "object" &&
    MANAGER_BLOCKED_WRITE_FIELDS.some((f) => (req.body as Record<string, unknown>)[f] !== undefined)
  ) {
    return res.status(403).json({ error: "Medical details can only be edited by a doctor" });
  }
  return next();
});

router.get("/", async (req: any, res) => {
  try {
    const { clinicId } = req.params;
    const filters = {
      search: req.query.search as string,
      status: req.query.status as string,
      page: parseInt(req.query.page as string) || 1,
      limit: parseInt(req.query.limit as string) || 20,
    };

    const result = await PatientService.listPatients(clinicId, filters);
    if (isMedicalRedactedRole(req.authUser?.role)) {
      result.data = result.data.map((patient: any) => redactPatientForRole(patient, req.authUser?.role));
    }
    return res.json(result);
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    return res.status(500).json({ error: error.message });
  }
});

router.get("/queue", async (req: any, res) => {
  try {
    const doctorId =
      req.authUser.role === "doctor"
        ? req.authUser.id
        : typeof req.query.doctorId === "string"
          ? req.query.doctorId
          : undefined;
    const result = await PatientService.listQueue(
      req.params.clinicId,
      doctorId,
    );
    if (isMedicalRedactedRole(req.authUser.role)) {
      result.data = result.data.map((p: any) => redactPatientForRole(p, req.authUser.role));
    }
    return res.json(result);
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    return res.status(500).json({ error: error.message });
  }
});

router.post("/", async (req: any, res) => {
  const { clinicId } = req.params;
  const parsed = CreatePatientBody.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid input",
      details: parsed.error.issues,
    });
  }

  try {
    const patient = await PatientService.createPatient(clinicId, parsed.data);
    return res.status(201).json(redactPatientForRole(patient, req.authUser?.role));
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    return res.status(500).json({ error: error.message });
  }
});

const RegisterAndQueueBody = z.object({
  patientId: z.string().optional(),
  appointmentId: z.string().optional(),
  name: z.string().min(2).optional(),
  phone: z.string().min(6).optional(),
  age: z.number().int().min(0).max(149).optional(),
  bloodType: z.string().nullish(),
  allergies: z.string().nullish(),
  notes: z.string().nullish(),
  visitType: z
    .enum(["New Consultation", "Follow-up", "Re-exam", "Emergency"])
    .optional(),
  doctorId: z.string().nullish(),
  cashCollected: z.boolean().optional(),
  collectedAmount: z.number().min(0).optional(),
  paymentStatus: z.enum(["free", "unpaid"]).optional(),
  paymentReference: z.string().max(120).nullish(),
  whatsappConsent: z.boolean().optional(),
  preferredLanguage: z.enum(["ar", "en"]).optional(),
});

router.post("/register-and-queue", async (req: any, res) => {
  const parsed = RegisterAndQueueBody.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({
        error: "Invalid queue registration",
        details: parsed.error.issues,
      });
  }
  if (
    !parsed.data.patientId &&
    (!parsed.data.name || !parsed.data.phone || parsed.data.age === undefined)
  ) {
    return res
      .status(400)
      .json({ error: "Name, phone, and age are required for a new patient" });
  }

  try {
    const patient = await PatientService.registerAndQueuePatient(
      req.params.clinicId,
      {
        id: req.authUser?.id,
        role: req.authUser?.role,
      },
      {
        ...parsed.data,
        ...(!parsed.data.patientId && parsed.data.cashCollected === undefined
          ? { cashCollected: true }
          : {}),
      },
    );
    return res.status(201).json(redactPatientForRole(patient, req.authUser?.role));
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    if (
      error.message ===
        "Only a reception supervisor or administrator can register an unpaid visit" ||
      error.message === "Only clinic management can waive payment for a visit"
    ) {
      return res.status(403).json({ error: error.message });
    }
    if (
      ["Patient not found", "Patient is already in the queue"].includes(
        error.message,
      )
    ) {
      return res.status(409).json({ error: error.message });
    }
    return res.status(400).json({ error: error.message });
  }
});

const BulkCheckInBody = z.object({
  patientIds: z.array(z.string().min(1)).min(1).max(100),
  visitType: z.enum(["New Consultation", "Follow-up", "Re-exam", "Emergency"]),
});

router.post("/bulk-check-in", async (req: any, res) => {
  const parsed = BulkCheckInBody.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({
        error: "Invalid bulk check-in request",
        details: parsed.error.issues,
      });
  }

  const patientIds: string[] = Array.from(new Set(parsed.data.patientIds));
  try {
    const result = await PatientService.bulkCheckInPatients(
      req.params.clinicId,
      patientIds,
      parsed.data.visitType,
      req.authUser,
    );
    return res.json(result);
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    return res.status(500).json({ error: error.message });
  }
});

router.get("/:patientId", async (req: any, res) => {
  try {
    const { clinicId, patientId } = req.params;
    const patient = await PatientService.getPatient(clinicId, patientId);
    return res.json(redactPatientForRole(patient, req.authUser?.role));
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    if (error.message === "Patient not found") {
      return res.status(404).json({ error: error.message });
    }
    return res.status(500).json({ error: error.message });
  }
});

router.put(
  "/:patientId",
  requireRole("admin", "doctor", "superadmin"),
  async (req: any, res) => {
    const { clinicId, patientId } = req.params;
    const parsed = CreatePatientBody.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid input" });
    }

    try {
      const patient = await PatientService.updatePatient(
        clinicId,
        patientId,
        parsed.data,
        req.authUser,
      );
      return res.json(patient);
    } catch (error: any) {
      if (error instanceof VisitGateError) {
        return res.status(error.status).json({ error: error.message, code: error.code });
      }
      if (error.message === "Patient not found") {
        return res.status(404).json({ error: error.message });
      }
      return res.status(500).json({ error: error.message });
    }
  },
);

router.patch("/:patientId", async (req: any, res) => {
  const { clinicId, patientId } = req.params;
  const parsed = PatchPatientBody.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid input",
      details: parsed.error.issues,
    });
  }

  const isAssistant = isMedicalRedactedRole(req.authUser?.role);
  if (parsed.data.status === "paid" && !parsed.data.paymentMethod) {
    return res
      .status(400)
      .json({
        error: "Payment method is required before marking a patient paid",
      });
  }
  const clinicalFields = ["diagnosis", "clinicalNotes", "chronicConditions"];
  if (
    isAssistant &&
    Object.keys(parsed.data).some(
      (field) =>
        clinicalFields.includes(field) ||
        ["in-progress", "completed"].includes((parsed.data as any).status),
    )
  ) {
    return res.status(403).json({ error: "Clinical updates require a Doctor" });
  }

  try {
    const patient = await PatientService.updatePatient(
      clinicId,
      patientId,
      parsed.data,
      req.authUser,
    );
    return res.json(redactPatientForRole(patient, req.authUser?.role));
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    if (error.message === "Patient not found") {
      return res.status(404).json({ error: error.message });
    }
    if (
      error.message === "Payment is required before check-in" ||
      error.message ===
        "A payment method is required before marking a patient paid"
    ) {
      return res.status(400).json({ error: error.message });
    }
    if (
      error.message === "Only reception or clinic management can record payments" ||
      error.message === "Only clinic management can void or edit recorded payments"
    ) {
      return res.status(403).json({ error: error.message });
    }
    if (error.message === "Patient is already marked paid") {
      return res.status(409).json({ error: error.message });
    }
    // A1 (legacy visits): the payment cannot be tied to a single visit, so the
    // desk gets the reason and reconciles the rows instead of retrying.
    if (
      error.message ===
        "This patient has more than one legacy cash row without a visit for this shift, so the payment cannot be tied to a single visit. Reconcile those rows before collecting." ||
      error.message ===
        "The legacy cash row for this visit is already recorded as paid. Reconcile it before collecting again."
    ) {
      return res.status(409).json({ error: error.message });
    }
    return res.status(500).json({ error: error.message });
  }
});

router.post("/:patientId/visits", async (req: any, res) => {
  if (!visitGateEnabled()) {
    return res.status(404).json({ error: "Visits are not enabled", code: "visits_disabled" });
  }
  try {
    const opened = await VisitService.openVisit({
      clinicId: req.params.clinicId,
      patientId: req.params.patientId,
      visitType: req.body?.visitType,
      assignedDoctorId: req.body?.doctorId ?? null,
      actor: { id: req.authUser?.id, role: req.authUser?.role },
    });
    return res.status(opened.created ? 201 : 200).json(opened.visit);
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    return res.status(400).json({ error: error.message });
  }
});

router.delete("/:patientId", async (req: any, res) => {
  if (req.authUser?.role === "manager") {
    return res.status(403).json({ error: "Forbidden" });
  }
  try {
    const { clinicId, patientId } = req.params;
    await PatientService.deletePatient(clinicId, patientId);
    return res.status(204).send();
  } catch (error: any) {
    if (error instanceof VisitGateError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    return res.status(500).json({ error: error.message });
  }
});

export default router;
