import { Router, type IRouter } from "express";
import healthRouter from "./health.js";
import authRouter from "./auth.js";
import clinicsRouter from "./clinics.js";
import patientsRouter from "./patients.js";
import labResultsRouter from "./lab-results.js";
import appointmentsRouter from "./appointments.js";
import financesRouter from "./finances.js";
import cashTransactionsRouter from "./cash-transactions.js";
import prescriptionsRouter from "./prescriptions.js";
import adminRouter from "./admin.js";
import teamRouter from "./team.js";
import pricesRouter from "./prices.js";
import invitationsRouter from "./invitations.js";
import adminToolsRouter from "./admin-tools.js";
import supportRouter from "./support.js";
import visitsRouter from "./visits.js";
import {
  appointmentRecoveryRouter,
  appointmentRecoverySchedulerRouter,
  whatsappWebhookRouter,
} from "./appointment-recovery.js";

const router: IRouter = Router();

router.use(healthRouter);
router.use("/auth", authRouter);
router.use("/invitations", invitationsRouter);
router.use("/clinics/:clinicId/team", teamRouter);
router.use("/clinics/:clinicId/prices", pricesRouter);
router.use("/clinics/:clinicId/visits", visitsRouter);
router.use("/clinics", clinicsRouter);
router.use("/clinics/:clinicId/patients/:patientId/lab-results", labResultsRouter);
router.use("/clinics/:clinicId/patients", patientsRouter);
router.use("/clinics/:clinicId/appointments", appointmentsRouter);
router.use("/clinics/:clinicId/appointment-recovery", appointmentRecoveryRouter);
router.use("/webhooks/whatsapp", whatsappWebhookRouter);
router.use("/internal/appointment-recovery", appointmentRecoverySchedulerRouter);
router.use("/clinics/:clinicId/finances", financesRouter);
router.use("/clinics/:clinicId/cash-transactions", cashTransactionsRouter);
router.use("/clinics/:clinicId/prescriptions", prescriptionsRouter);
router.use("/admin", adminRouter);
router.use("/support", supportRouter);
router.use("/platform", adminToolsRouter);

export default router;
