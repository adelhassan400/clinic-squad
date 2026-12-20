import { eq, and, or, ilike, count, sql, SQL, inArray, desc, isNull } from "drizzle-orm";
import {
  db,
  patientsTable,
  visitsTable,
  visitWaiversTable,
  appointmentsTable,
  cashTransactionsTable,
  clinicsTable,
  usersTable,
  Patient,
  CashTransaction,
} from "@workspace/db";
import { randomUUID } from "crypto";
import { canAccessFinance, canCollectPayment } from "../lib/access-policy.js";
import { resolveVisitPrice } from "../lib/visit-prices.js";
import { VisitService, visitGateEnabled, logArrivalPayment } from "./visit.service.js";
import { decideQueue, VisitGateError } from "../lib/visit-gate.js";

export interface PatientActor {
  id: string;
  role: string;
  /** Founding owner of the clinic; resolved inside the service when omitted. */
  isFounder?: boolean;
}

// Payment fields a PATCH may carry. Writing any of them, or setting
// status "paid", is recording money and gated by the financial matrix.
const PAYMENT_WRITE_FIELDS = [
  "paymentStatus",
  "paymentAmount",
  "paymentMethod",
  "paymentReference",
  "paymentCollectedBy",
  "paymentShiftDate",
  "paymentReceivedAt",
];

function formatEgyptDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

function formatEgyptTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Cairo",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${values.hour}:${values.minute}`;
}

export interface PatientFilters {
  search?: string;
  status?: string;
  page?: number;
  limit?: number;
}

function whatsappConsentFields(value: unknown) {
  if (value === true) return { whatsappOptInAt: new Date(), whatsappOptOutAt: null };
  if (value === false) return { whatsappOptInAt: null, whatsappOptOutAt: new Date() };
  return {};
}

export class PatientService {
  static async listPatients(clinicId: string, filters: PatientFilters) {
    const { search, status, page = 1, limit = 20 } = filters;
    const offset = (page - 1) * limit;

    const conditions: SQL[] = [eq(patientsTable.clinicId, clinicId)];

    if (status) {
      conditions.push(eq(patientsTable.status, status));
    }

    if (search) {
      const s = `%${search}%`;
      conditions.push(
        or(
          ilike(patientsTable.name, s),
          ilike(patientsTable.phone, s),
          ilike(patientsTable.code, s),
        )!,
      );
    }

    const whereClause = and(...conditions)!;

    const [countResult] = await db
      .select({ value: count() })
      .from(patientsTable)
      .where(whereClause);

    const total = countResult.value;

    const data = await db
      .select()
      .from(patientsTable)
      .where(whereClause)
      .limit(limit)
      .offset(offset)
      .orderBy(patientsTable.name);

    return {
      data: data.map(this.serialize),
      total,
      page,
      limit,
    };
  }

  static async getPatient(clinicId: string, patientId: string) {
    const [patient] = await db
      .select()
      .from(patientsTable)
      .where(
        and(
          eq(patientsTable.id, patientId),
          eq(patientsTable.clinicId, clinicId),
        ),
      )
      .limit(1);

    if (!patient) throw new Error("Patient not found");
    return this.serialize(patient);
  }

  static async createPatient(clinicId: string, data: any) {
    return await db.transaction(async (tx: any) => {
      const id = randomUUID();
      const code = await this.nextPatientCode(clinicId, tx);

      const { whatsappConsent, ...patientData } = data;
      await tx.insert(patientsTable).values({
        id,
        clinicId,
        code,
        ...patientData,
        ...whatsappConsentFields(whatsappConsent),
        // Keep the initial visit type on the patient record so the table and check-in share one value.
        visitType: data.visitType || "New Consultation",
        status: data.status || "registered",
      });

      const [newPatient] = await tx
        .select()
        .from(patientsTable)
        .where(eq(patientsTable.id, id))
        .limit(1);

      return this.serialize(newPatient);
    });
  }

  /** One transaction for every arrival, including scheduled and legacy check-ins. */
  /** Founding owner of the clinic gets owner-level financial rights. */
  private static async resolveFounder(clinicId: string, actor: PatientActor): Promise<boolean> {
    if (actor.isFounder !== undefined) return actor.isFounder;
    const [clinic] = await db
      .select({ ownerId: clinicsTable.ownerId })
      .from(clinicsTable)
      .where(eq(clinicsTable.id, clinicId))
      .limit(1);
    return clinic?.ownerId === actor.id;
  }

  static async registerAndQueuePatient(
    clinicId: string,
    actor: PatientActor,
    data: any,
    transaction?: any,
  ): Promise<any> {
    const isFounder = await this.resolveFounder(clinicId, actor);
    const desk = canCollectPayment(actor.role) || isFounder;
    const ownerLevel = canAccessFinance(actor.role) || isFounder;
    const run = async (tx: any) => {
      // Serialize patient-code allocation as well as repeated arrivals in this clinic.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${clinicId}))`,
      );
      let patient: any;
      if (data.patientId) {
        [patient] = await tx
          .select()
          .from(patientsTable)
          .where(
            and(
              eq(patientsTable.id, data.patientId),
              eq(patientsTable.clinicId, clinicId),
            ),
          )
          .limit(1)
          .for("update");
        if (!patient) throw new Error("Patient not found");
        if (["waiting", "in-progress"].includes(patient.status))
          throw new Error("Patient is already in the queue");
      } else {
        const code = await this.nextPatientCode(clinicId, tx);
        [patient] = await tx
          .insert(patientsTable)
          .values({
            id: randomUUID(),
            clinicId,
            code,
            name: data.name,
            phone: data.phone,
            age: data.age,
            bloodType: data.bloodType ?? null,
            allergies: data.allergies ?? null,
            notes: data.notes ?? null,
            preferredLanguage: data.preferredLanguage ?? "ar",
            ...whatsappConsentFields(data.whatsappConsent),
          })
          .returning();
      }
      if (data.whatsappConsent !== undefined || data.preferredLanguage !== undefined) {
        [patient] = await tx.update(patientsTable).set({
          ...whatsappConsentFields(data.whatsappConsent),
          ...(data.preferredLanguage ? { preferredLanguage: data.preferredLanguage } : {}),
          updatedAt: new Date(),
        }).where(and(eq(patientsTable.id, patient.id), eq(patientsTable.clinicId, clinicId))).returning();
      }
      let appointment: any;
      if (data.appointmentId) {
        [appointment] = await tx
          .select()
          .from(appointmentsTable)
          .where(
            and(
              eq(appointmentsTable.id, data.appointmentId),
              eq(appointmentsTable.clinicId, clinicId),
              eq(appointmentsTable.patientId, patient.id),
            ),
          )
          .limit(1)
          .for("update");
        if (!appointment) throw new Error("Appointment not found");
        if (appointment.status !== "scheduled")
          throw new Error("Appointment is not scheduled");
        // The appointment's own zone decides whether it is today, so a clinic
        // zone change never makes a booked appointment invalid.
        const appointmentZone = appointment.timeZoneAtBook ?? "Africa/Cairo";
        const appointmentToday = new Intl.DateTimeFormat("en-CA", {
          timeZone: appointmentZone,
        }).format(new Date());
        if (appointment.date !== appointmentToday)
          throw new Error("Only today's appointments can be checked in");
      }
      const visitType =
        data.visitType ??
        appointment?.type ??
        patient.visitType ??
        "New Consultation";
      const doctorId = data.doctorId ?? patient.assignedDoctorId ?? null;
      if (doctorId) {
        const [doctor] = await tx
          .select()
          .from(usersTable)
          .where(
            and(
              eq(usersTable.id, doctorId),
              eq(usersTable.clinicId, clinicId),
              inArray(usersTable.role, ["admin", "doctor"]),
              eq(usersTable.isBlocked, false),
            ),
          )
          .limit(1);
        if (!doctor) throw new Error("Invalid assigned doctor");
      }
      // Recording collected cash is desk work. Non-desk roles (doctor, nurse,
      // assistant) can still queue arrivals, but the visit is always unpaid
      // and the desk collects at checkout.
      let forcedUnpaid = false;
      if (data.cashCollected === true && !desk) {
        data = {
          ...data,
          cashCollected: false,
          collectedAmount: undefined,
          paymentStatus: undefined,
          paymentMethod: undefined,
          paymentReference: undefined,
        };
        forcedUnpaid = true;
      }
      const explicitPayment = data.cashCollected !== undefined;
      let cashCollected = data.cashCollected === true;
      // The clinic's versioned price list is the source of truth for a visit's
      // amount. An appointment's explicit fee is the price agreed at booking,
      // so it wins for scheduled arrivals. Neither is an invented zero.
      const appointmentFee =
        appointment?.fee != null ? Number(appointment.fee).toFixed(2) : null;
      const resolvedPrice =
        appointmentFee == null
          ? await resolveVisitPrice(clinicId, visitType, doctorId, tx)
          : null;
      const pricedAmount = resolvedPrice
        ? Number(resolvedPrice.amount).toFixed(2)
        : null;
      const suppliedAmount = Number.isFinite(data.collectedAmount)
        ? Number(data.collectedAmount)
        : null;
      // Cash collected is the money the desk actually took. When no amount is
      // supplied it is the clinic price, never a zero or an invented number.
      // With nothing priced and nothing collected there is nothing to record,
      // so the visit is queued unpaid and flagged price_not_configured below.
      let noPriceToCollect = false;
      if (cashCollected && (suppliedAmount == null || suppliedAmount < 0)) {
        if (pricedAmount == null) {
          cashCollected = false;
          noPriceToCollect = true;
        }
      }
      if (
        explicitPayment &&
        !cashCollected &&
        !forcedUnpaid &&
        !noPriceToCollect
      ) {
        if (data.paymentStatus === "free") {
          // Waiving payment is an owner-level financial decision.
          if (!ownerLevel) {
            throw new Error("Only clinic management can waive payment for a visit");
          }
        } else if (
          !["admin", "manager", "doctor", "superadmin"].includes(actor.role) &&
          !isFounder
        ) {
          throw new Error(
            "Only a reception supervisor or administrator can register an unpaid visit",
          );
        }
      }
      // Only a patient currently marked paid represents advance payment. Never
      // carry an old completed visit's payment into a new visit.
      // With the visit gate on, an older payment never carries into a new
      // visit (v7.1: old payments are never auto-moved). Only money collected
      // for this visit, or a waiver recorded on it, satisfies the gate.
      const prepaid =
        !visitGateEnabled() &&
        !explicitPayment &&
        patient.status === "paid" &&
        patient.paymentStatus === "paid";
      const paymentStatus = noPriceToCollect
        ? "unpaid"
        : cashCollected || prepaid
          ? "paid"
          : explicitPayment && data.paymentStatus === "free"
            ? "free"
            : "unpaid";
      // A visit with no configured price is marked price_not_configured with a
      // NULL amount: zero is never recorded as a real price, no zero collection
      // is created, and checkout stays blocked until management sets a price.
      const priceNotConfigured =
        paymentStatus === "unpaid" && appointmentFee == null && pricedAmount == null;
      let finalPaymentStatus = priceNotConfigured ? "price_not_configured" : paymentStatus;
      let amount =
        paymentStatus === "free"
          ? "0.00"
          : cashCollected
            ? (suppliedAmount != null ? suppliedAmount.toFixed(2) : pricedAmount)
            : prepaid
              ? Number(patient.paymentAmount ?? 0).toFixed(2)
              : (appointmentFee ?? pricedAmount);
      // The appointment records which price row its amount came from, so a
      // later price change never rewrites what this visit was charged. A desk
      // that collected a different amount keeps that amount and no price link.
      const amountMatchesPrice =
        pricedAmount != null &&
        amount != null &&
        Math.abs(Number(amount) - Number(pricedAmount)) < 0.005;
      const appointmentPriceId = amountMatchesPrice
        ? resolvedPrice!.id
        : (appointment?.priceId ?? null);
      const now = new Date();
      const shiftDate = formatEgyptDate(now);
      const appointmentId = appointment?.id ?? randomUUID();
      // One visit id per arrival. The cash ledger row carries it, and the unique
      // index on cash_transactions (clinic_id, visit_id) makes a second ledger
      // row for the same visit impossible (audit finding A1).
      // Every arrival opens a visit: the schema ties the cash ledger to one
      // (unique (clinic_id, visit_id)), so the row must exist even while the
      // gate is closed. The flag decides whether an unmet condition refuses
      // the arrival, not whether a visit exists.
      const opened = await VisitService.openOrGetVisitForArrival(tx, {
        clinicId,
        patientId: patient.id,
        appointmentId: appointment?.id ?? null,
        visitType,
        assignedDoctorId: doctorId,
        actor,
      });
      const visitId: string = opened.visit.id;
      const condition = await VisitService.queueConditionFor(tx, visitId);
      let waiverOnVisit = false;
      if (visitGateEnabled()) {
        const gate = decideQueue({
          visitStatus: condition.visitStatus,
          paymentStatus: finalPaymentStatus,
          // A paid row this request writes counts; money from an older visit
          // does not.
          paidCashLinkedToVisit: condition.paidCash || cashCollected,
          activeWaiver: condition.waiver,
        });
        if (!gate.ok) throw gate.error;
        waiverOnVisit = condition.waiver;
        if (waiverOnVisit) {
          // A documented waiver is the only free path: the mirror row reads
          // free, and no zero-value cash row is ever created.
          finalPaymentStatus = "free";
          amount = "0.00";
        }
      }
      const paymentMethod = cashCollected
        ? "cash"
        : prepaid
          ? patient.paymentMethod
          : null;
      const [updated] = await tx
        .update(patientsTable)
        .set({
          status: "waiting",
          checkedInAt: now,
          activeAppointmentId: appointmentId,
          activeVisitId: visitId,
          visitType,
          assignedDoctorId: doctorId,
          paymentStatus: finalPaymentStatus,
          paymentAmount: amount,
          paymentMethod,
          paymentReference:
            data.paymentReference ??
            (prepaid ? patient.paymentReference : null),
          paymentCollectedBy: cashCollected
            ? actor.id
            : prepaid
              ? patient.paymentCollectedBy
              : null,
          paymentShiftDate: shiftDate,
          paymentReceivedAt: cashCollected
            ? now
            : prepaid
              ? patient.paymentReceivedAt
              : null,
        })
        .where(eq(patientsTable.id, patient.id))
        .returning();
      if (appointment) {
        await tx
          .update(appointmentsTable)
          .set({ status: "waiting", type: visitType, fee: amount, priceId: appointmentPriceId })
          .where(eq(appointmentsTable.id, appointmentId));
      } else {
        await tx
          .insert(appointmentsTable)
          .values({
            id: appointmentId,
            clinicId,
            patientId: patient.id,
            patientName: patient.name,
            date: shiftDate,
            time: formatEgyptTime(now),
            status: "waiting",
            type: visitType,
            fee: amount,
            priceId: appointmentPriceId,
          });
      }
      if (!priceNotConfigured && !waiverOnVisit) {
        await tx
          .insert(cashTransactionsTable)
          .values({
            id: randomUUID(),
            clinicId,
            patientId: patient.id,
            visitId,
            doctorId,
            collectedBy: actor.id,
            visitType,
            amount,
            status: finalPaymentStatus,
            paymentMethod,
            shiftDate,
          });
      }
      if (visitGateEnabled() && cashCollected && amount != null) {
        await logArrivalPayment(tx, {
          clinicId,
          patientId: patient.id,
          visitId,
          shiftDate,
          amount: String(amount),
          actor,
        });
      }
      // Queue the visit only when a condition exists. With the flag closed an
      // unpaid arrival still marks the patient waiting as it always has, and
      // its visit stays open instead of failing the database invariant.
      if (condition.waiver || condition.paidCash || cashCollected) {
        await VisitService.queueVisit(tx, { clinicId, visitId, actor });
      }
      return this.serialize(updated);
    };
    return transaction ? run(transaction) : db.transaction(run);
  }

  static async listQueue(clinicId: string, doctorId?: string) {
    // With the visit gate on, the queue is the set of visits that are queued or
    // in progress, and each is presented as the patient row the screens already
    // render. The patient row itself is not rewritten: the visit stays the
    // source of truth for the gate, and the read is shaped for the screens.
    // With the gate off this method is exactly what it was before.
    if (visitGateEnabled()) {
      const visitConditions = [
        eq(visitsTable.clinicId, clinicId),
        inArray(visitsTable.status, ["queued", "in_progress"]),
      ];
      if (doctorId) {
        // Design v7 section 5 and test 41: a doctor sees the visits assigned to
        // them and the unassigned ones (so a walk-in can be claimed), and never
        // another doctor's visit. The visit's own doctor wins over the patient's.
        const owningDoctor = sql`coalesce(${visitsTable.assignedDoctorId}, ${patientsTable.assignedDoctorId})`;
        visitConditions.push(sql`(${owningDoctor} IS NULL OR ${owningDoctor} = ${doctorId})`);
      }
      const visitRows = await db
        .select({
          patient: patientsTable,
          visitStatus: visitsTable.status,
          paidAmount: cashTransactionsTable.amount,
          waiverId: visitWaiversTable.id,
        })
        .from(visitsTable)
        .innerJoin(
          patientsTable,
          and(
            eq(patientsTable.id, visitsTable.patientId),
            eq(patientsTable.clinicId, visitsTable.clinicId),
          ),
        )
        .leftJoin(
          cashTransactionsTable,
          and(
            eq(cashTransactionsTable.visitId, visitsTable.id),
            eq(cashTransactionsTable.status, "paid"),
          ),
        )
        .leftJoin(
          visitWaiversTable,
          and(
            eq(visitWaiversTable.visitId, visitsTable.id),
            isNull(visitWaiversTable.revokedAt),
          ),
        )
        .where(and(...visitConditions))
        .orderBy(
          sql`case when ${visitsTable.status} = 'in_progress' then 0 else 1 end`,
          sql`${visitsTable.queuedAt} ASC NULLS LAST`,
          patientsTable.id,
        );
      return {
        data: visitRows.map((row) => ({
          ...this.serialize(row.patient),
          status: row.visitStatus === "in_progress" ? "in-progress" : "waiting",
          // The visit owns the money state now; show it on the row the screens
          // already read, without writing anything to the patient record.
          paymentStatus: row.paidAmount != null ? "paid" : row.waiverId ? "free" : row.patient.paymentStatus,
          paymentAmount: row.paidAmount ?? row.patient.paymentAmount,
        })),
      };
    }

    const conditions = [
      eq(patientsTable.clinicId, clinicId),
      inArray(patientsTable.status, ["waiting", "in-progress"]),
    ];
    if (doctorId) conditions.push(eq(patientsTable.assignedDoctorId, doctorId));
    const rows = await db
      .select()
      .from(patientsTable)
      .where(and(...conditions))
      .orderBy(
        sql`case when ${patientsTable.status} = 'in-progress' then 0 else 1 end`,
        sql`${patientsTable.checkedInAt} ASC NULLS LAST`,
        patientsTable.id,
      );
    return { data: rows.map(this.serialize) };
  }

  static async bulkCheckInPatients(
    clinicId: string,
    patientIds: string[],
    visitType: string,
    actor: { id: string; role: string },
  ) {
    // v7.1: per-visit outcomes. One refused patient must not hide the result of
    // the others, so each arrival runs in its own transaction and reports its
    // own outcome instead of failing the whole batch.
    const selected = await db
      .select()
      .from(patientsTable)
      .where(
        and(
          eq(patientsTable.clinicId, clinicId),
          inArray(patientsTable.id, patientIds),
        ),
      );
    const missingIds = patientIds.filter(
      (id) => !selected.some((p: any) => p.id === id),
    );
    const outcomes: Array<{
      patientId: string;
      outcome: "queued" | "refused" | "skipped";
      code?: string | null;
      reason?: string;
    }> = [];
    for (const id of missingIds) {
      outcomes.push({ patientId: id, outcome: "skipped", reason: "not_found" });
    }
    for (const p of selected as any[]) {
      if (!["paid", "waiting", "in-progress"].includes(p.status)) {
        outcomes.push({ patientId: p.id, outcome: "skipped", reason: "not_paid" });
        continue;
      }
      if (["waiting", "in-progress"].includes(p.status)) {
        outcomes.push({ patientId: p.id, outcome: "skipped", reason: "already_in_queue" });
        continue;
      }
      try {
        await this.registerAndQueuePatient(clinicId, actor, {
          patientId: p.id,
          visitType,
        });
        outcomes.push({ patientId: p.id, outcome: "queued" });
      } catch (error: any) {
        outcomes.push({
          patientId: p.id,
          outcome: "refused",
          code: error?.code ?? null,
          reason: error?.message ?? "refused",
        });
      }
    }
    const queued = outcomes.filter((o) => o.outcome === "queued").length;
    return {
      outcomes,
      updatedCount: queued,
      skippedCount: outcomes.filter((o) => o.outcome !== "queued").length,
      skippedInProgressCount: outcomes.filter((o) => o.reason === "already_in_queue").length,
      skippedInProgressIds: outcomes
        .filter((o) => o.reason === "already_in_queue")
        .map((o) => o.patientId),
      skippedUnpaidIds: outcomes
        .filter((o) => o.reason === "not_paid")
        .map((o) => o.patientId),
      missingIds,
    };
  }

  static async updatePatient(
    clinicId: string,
    patientId: string,
    updates: any,
    actor?: PatientActor,
  ) {
    if (updates.status === "waiting") {
      if (!actor) throw new Error("Check-in requires an authenticated actor");
      return this.registerAndQueuePatient(clinicId, actor, {
        patientId,
        visitType: updates.visitType,
      });
    }
    const [currentPatient] = await db
      .select({
        status: patientsTable.status,
        paymentStatus: patientsTable.paymentStatus,
        paymentAmount: patientsTable.paymentAmount,
        activeVisitId: patientsTable.activeVisitId,
        assignedDoctorId: patientsTable.assignedDoctorId,
        visitType: patientsTable.visitType,
      })
      .from(patientsTable)
      .where(
        and(
          eq(patientsTable.id, patientId),
          eq(patientsTable.clinicId, clinicId),
        ),
      )
      .limit(1);

    if (!currentPatient) throw new Error("Patient not found");

    // Free is not a status the desk can set: it needs a documented waiver on
    // the visit, exactly like the queue routes (Dec 5: unpaid cannot become
    // free through a normal PATCH).
    if (
      visitGateEnabled() &&
      updates.paymentStatus === "free" &&
      currentPatient.paymentStatus !== "free"
    ) {
      const condition = currentPatient.activeVisitId
        ? await VisitService.queueConditionFor(db, currentPatient.activeVisitId)
        : null;
      if (!condition?.waiver) {
        throw new VisitGateError(
          "waiver_required",
          409,
          "A free visit needs a documented waiver for this visit",
        );
      }
    }

    // Financial enforcement (service level, mirrors FINANCIAL_RBAC.md):
    // recording money is desk work; voiding, waiving or editing a recorded
    // payment is owner-level. The founding owner counts as both.
    const touchesPayment =
      updates.status === "paid" ||
      PAYMENT_WRITE_FIELDS.some((field) => updates[field] !== undefined);
    if (touchesPayment) {
      if (!actor) throw new Error("Payment updates require an authenticated actor");
      const isFounder = await this.resolveFounder(clinicId, actor);
      const desk = canCollectPayment(actor.role) || isFounder;
      const ownerLevel = canAccessFinance(actor.role) || isFounder;
      if (!desk) {
        throw new Error("Only reception or clinic management can record payments");
      }
      const voiding =
        currentPatient.paymentStatus === "paid" &&
        (updates.paymentStatus === "unpaid" || updates.paymentStatus === "free");
      const waiving =
        updates.paymentStatus === "free" && currentPatient.paymentStatus !== "free";
      const editingRecordedPayment =
        currentPatient.paymentStatus === "paid" &&
        updates.status !== "paid" &&
        (updates.paymentAmount !== undefined ||
          updates.paymentMethod !== undefined ||
          updates.paymentReceivedAt !== undefined ||
          updates.paymentShiftDate !== undefined);
      if ((voiding || waiving || editingRecordedPayment) && !ownerLevel) {
        throw new Error("Only clinic management can void or edit recorded payments");
      }
      // One payment per visit: re-marking a paid visit paid is rejected so a
      // double tap or repeated request can never record the money twice.
      if (
        updates.status === "paid" &&
        currentPatient.status === "paid" &&
        currentPatient.paymentStatus === "paid"
      ) {
        throw new VisitGateError(
          "already_paid",
          409,
          "This visit is already recorded as paid",
        );
      }
    }

    // Queue registration no longer requires prepayment. Legacy check-in paths remain
    // available and are marked unpaid unless an existing payment state is preserved.
    if (
      updates.status === "paid" &&
      !["cash", "vodafone_cash", "instapay", "card", "other"].includes(
        updates.paymentMethod,
      )
    ) {
      throw new Error(
        "A payment method is required before marking a patient paid",
      );
    }
    if (
      updates.status === "in-progress" &&
      !["waiting", "in-progress"].includes(currentPatient.status)
    ) {
      throw new Error(
        "Patient must be in the waiting list before starting a session",
      );
    }

    const dbUpdates: Record<string, any> = {};

    // Walk-in fix: a visit checked in without an appointment records amount 0.
    // When the desk marks it paid it may supply the collected amount, which
    // fills a zero recorded amount. A non-zero recorded amount is NEVER
    // rewritten here, so historical payments stay untouched for audit.
    const recordedAmount = Number(currentPatient.paymentAmount ?? 0);
    const fillingZeroAmount =
      updates.status === "paid" &&
      recordedAmount === 0 &&
      typeof updates.paymentAmount === "number" &&
      Number.isFinite(updates.paymentAmount) &&
      updates.paymentAmount >= 0;

    // Explicitly handle fields that might be null/undefined
    const fields = [
      "name",
      "phone",
      "age",
      "dateOfBirth",
      "bloodType",
      "allergies",
      "notes",
      "visitType",
      "status",
      "assignedDoctorId",
      "paymentStatus",
      "paymentMethod",
      "paymentReference",
      "paymentCollectedBy",
      "paymentShiftDate",
      "paymentReceivedAt",
      "diagnosis",
      "clinicalNotes",
      "chronicConditions",
    ];

    for (const field of fields) {
      if (updates[field] !== undefined) {
        dbUpdates[field] = updates[field] ?? null;
      }
    }
    Object.assign(dbUpdates, whatsappConsentFields(updates.whatsappConsent));
    if (updates.preferredLanguage !== undefined) dbUpdates.preferredLanguage = updates.preferredLanguage;

    if (updates.status === "waiting" && updates.paymentStatus === undefined) {
      dbUpdates.paymentStatus = currentPatient.paymentStatus ?? "unpaid";
    }

    if (updates.status === "paid") {
      if (currentPatient.paymentStatus === "price_not_configured") {
        // No configured price and no recorded amount: only an explicit amount
        // collected now can settle the visit. Marking paid without one stays
        // blocked so no zero is ever recorded as a real price.
        if (
          typeof updates.paymentAmount !== "number" ||
          !Number.isFinite(updates.paymentAmount) ||
          updates.paymentAmount < 0
        ) {
          throw new Error(
            "No price is configured for this visit yet; collect an explicit amount or have clinic management set a visit price first",
          );
        }
        dbUpdates.paymentAmount = Number(updates.paymentAmount).toFixed(2);
      }
      dbUpdates.paymentStatus = "paid";
      dbUpdates.paymentReceivedAt = new Date();
      if (fillingZeroAmount) {
        dbUpdates.paymentAmount = Number(updates.paymentAmount).toFixed(2);
      }
    }

    if (Object.keys(dbUpdates).length > 0) {
      await db.transaction(async (tx) => {
        // A1 (double payment): lock the visit row before writing anything, then
        // re-check "already paid" against the locked row. The check further up
        // reads without a lock, so five parallel requests could all pass it and
        // each record the same money (the audit saw five ledger rows and a day
        // total of 1500 EGP for one 300 EGP visit). This second check cannot be
        // raced: the row lock serialises the requests, so every request after
        // the first sees status = paid and is rejected.
        const [locked] = await tx
          .select({
            status: patientsTable.status,
            paymentStatus: patientsTable.paymentStatus,
            activeVisitId: patientsTable.activeVisitId,
          })
          .from(patientsTable)
          .where(
            and(
              eq(patientsTable.id, patientId),
              eq(patientsTable.clinicId, clinicId),
            ),
          )
          .limit(1)
          .for("update");
        if (!locked) throw new Error("Patient not found");
        if (
          updates.status === "paid" &&
          locked.status === "paid" &&
          locked.paymentStatus === "paid"
        ) {
          throw new VisitGateError(
            "already_paid",
            409,
            "This visit is already recorded as paid",
          );
        }
        // A payment always points at a visit that really exists. A patient with
        // no visit id (a legacy arrival, or an arrival from before this table
        // existed) gets today's real visit opened here; no visit id is ever
        // minted on its own, and no legacy row is re-assigned.
        let visitId = locked.activeVisitId;
        const legacyVisit = !locked.activeVisitId;
        if (updates.status === "paid" && !visitId) {
          const opened = await VisitService.openOrGetVisitForArrival(tx, {
            clinicId,
            patientId,
            visitType: currentPatient.visitType ?? "New Consultation",
            assignedDoctorId: currentPatient.assignedDoctorId ?? null,
            actor: actor!,
          });
          visitId = opened.visit.id;
          await tx
            .update(patientsTable)
            .set({ activeVisitId: visitId })
            .where(
              and(
                eq(patientsTable.id, patientId),
                eq(patientsTable.clinicId, clinicId),
              ),
            );
        }
        await tx
          .update(patientsTable)
          .set(dbUpdates)
          .where(
            and(
              eq(patientsTable.id, patientId),
              eq(patientsTable.clinicId, clinicId),
            ),
          );
        // Keep the ledger in step: marking the visit paid at checkout marks
        // the day's cash transaction paid too, so daily totals count it.
        if (updates.status === "paid") {
          const shiftDate = dbUpdates.paymentShiftDate ?? formatEgyptDate();
          // A1 correction (visit binding): the ledger row is chosen by the visit
          // being paid, never by "newest open row for this patient today". One
          // patient can hold two visits on the same day, each with its own row,
          // and collecting for one visit must never mark the other visit's row
          // paid. The patient id is the same on both rows, so it cannot decide.
          const [boundRow] = visitId
            ? await tx
                .select()
                .from(cashTransactionsTable)
                .where(
                  and(
                    eq(cashTransactionsTable.clinicId, clinicId),
                    eq(cashTransactionsTable.visitId, visitId),
                  ),
                )
                .limit(1)
                .for("update")
            : [];
          // A1 correction (legacy visits): a row written before the visit id
          // existed carries visit_id NULL and sits outside the unique index.
          // Link it to this visit inside the same transaction when exactly one
          // row can be identified. Two or more candidates would be a guess, so
          // the collection stops with a clear message instead of picking one or
          // writing a second payment.
          let legacyRow: CashTransaction | undefined;
          if (!boundRow && legacyVisit) {
            const candidates = await tx
              .select()
              .from(cashTransactionsTable)
              .where(
                and(
                  eq(cashTransactionsTable.clinicId, clinicId),
                  eq(cashTransactionsTable.patientId, patientId),
                  eq(cashTransactionsTable.shiftDate, shiftDate),
                  isNull(cashTransactionsTable.visitId),
                ),
              )
              .orderBy(desc(cashTransactionsTable.createdAt))
              .limit(2)
              .for("update");
            if (candidates.length > 1) {
              throw new Error(
                "This patient has more than one legacy cash row without a visit for this shift, so the payment cannot be tied to a single visit. Reconcile those rows before collecting.",
              );
            }
            if (candidates.length === 1) {
              if (candidates[0].status === "paid") {
                throw new Error(
                  "The legacy cash row for this visit is already recorded as paid. Reconcile it before collecting again.",
                );
              }
              // v7.1: legacy rows are grandfathered read-only - "legacy
              // untouched, no rewrite, no backfill". Collecting for this
              // patient would have to rewrite that row, so the collection
              // stops here and the desk reconciles it from the legacy report.
              // Nothing about the row is changed.
              throw new VisitGateError(
                "legacy_row_read_only",
                409,
                "This patient still has a legacy cash row with no visit. Legacy rows are read-only, so the collection was not recorded and nothing was changed. Reconcile the legacy row before collecting.",
              );
            }
          }
          const txn = boundRow ?? legacyRow;
          if (txn) {
            await tx
              .update(cashTransactionsTable)
              .set({
                // A row already marked paid keeps its amount and method: a visit
                // collected at check-in is never recorded a second time.
                ...(txn.status === "paid"
                  ? {}
                  : {
                      status: "paid",
                      paymentMethod: updates.paymentMethod ?? txn.paymentMethod ?? "cash",
                      ...(fillingZeroAmount && Number(txn.amount ?? 0) === 0
                        ? { amount: Number(updates.paymentAmount).toFixed(2) }
                        : {}),
                    }),
                // A legacy row keeps its own linkage: it is never re-assigned
                // to a visit. Only rows written from now on carry a visit id.
                ...(visitId && !txn.visitId && !legacyVisit ? { visitId } : {}),
              })
              .where(eq(cashTransactionsTable.id, txn.id));
          } else {
            // No open row exists for this visit: check-in never auto-creates
            // one for an unpriced visit, so the collection being marked now
            // is recorded here. Zero amounts never create a row: zero is not
            // a real collection.
            const collected = Number(
              dbUpdates.paymentAmount ?? currentPatient.paymentAmount ?? 0,
            );
            if (collected > 0) {
              await tx.insert(cashTransactionsTable).values({
                id: randomUUID(),
                clinicId,
                patientId,
                visitId: visitId ?? null,
                doctorId: currentPatient.assignedDoctorId ?? null,
                collectedBy: actor?.id ?? null,
                visitType: currentPatient.visitType ?? "New Consultation",
                amount: collected.toFixed(2),
                status: "paid",
                paymentMethod: updates.paymentMethod ?? "cash",
                shiftDate: dbUpdates.paymentShiftDate ?? formatEgyptDate(),
              });
            }
          }
        }
        // Owner-level voiding or waiving moves the day's paid transaction the
        // same way, so the ledger never keeps money the visit no longer has.
        if (
          (updates.paymentStatus === "unpaid" || updates.paymentStatus === "free") &&
          currentPatient.paymentStatus === "paid"
        ) {
          const shiftDate = dbUpdates.paymentShiftDate ?? formatEgyptDate();
          const [txn] = await tx
            .select()
            .from(cashTransactionsTable)
            .where(
              and(
                eq(cashTransactionsTable.clinicId, clinicId),
                eq(cashTransactionsTable.patientId, patientId),
                eq(cashTransactionsTable.shiftDate, shiftDate),
                eq(cashTransactionsTable.status, "paid"),
              ),
            )
            .orderBy(desc(cashTransactionsTable.createdAt))
            .limit(1)
            .for("update");
          if (txn) {
            await tx
              .update(cashTransactionsTable)
              .set({ status: updates.paymentStatus, paymentMethod: null })
              .where(eq(cashTransactionsTable.id, txn.id));
          }
        }
        if (["in-progress", "completed"].includes(updates.status)) {
          const [p] = await tx
            .select()
            .from(patientsTable)
            .where(eq(patientsTable.id, patientId))
            .limit(1);
          if (p.activeAppointmentId)
            await tx
              .update(appointmentsTable)
              .set({ status: updates.status })
              .where(
                and(
                  eq(appointmentsTable.id, p.activeAppointmentId),
                  eq(appointmentsTable.clinicId, clinicId),
                ),
              );
        }
      });
    }

    return this.getPatient(clinicId, patientId);
  }

  static async deletePatient(clinicId: string, patientId: string) {
    await db
      .delete(patientsTable)
      .where(
        and(
          eq(patientsTable.id, patientId),
          eq(patientsTable.clinicId, clinicId),
        ),
      );
  }

  /**
   * Hand out the next patient code for a clinic, atomically (audit A2).
   *
   * Reading the highest code and adding one is only safe if no other
   * registration can read the same value in between. The per-clinic advisory
   * lock is held until the surrounding transaction ends, so concurrent
   * registrations in one clinic queue up and each gets its own number. Every
   * caller must pass the transaction it will insert in, or the lock is
   * released before the insert and the guarantee is gone.
   *
   * The number is the highest numeric PT-<n> suffix, not the highest string:
   * after PT-9999 a text comparison would keep returning PT-9999.
   */
  private static async nextPatientCode(clinicId: string, tx: any = db) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${clinicId}))`);

    const [row] = await tx
      .select({
        next: sql<number>`coalesce(max(substring(${patientsTable.code} from 'PT-([0-9]+)')::int), 0) + 1`,
      })
      .from(patientsTable)
      .where(eq(patientsTable.clinicId, clinicId));

    const num = Number(row?.next ?? 1);
    return `PT-${num.toString().padStart(4, "0")}`;
  }

  private static serialize(p: Patient) {
    return {
      ...p,
      checkedInAt: p.checkedInAt?.toISOString() ?? null,
      whatsappOptInAt: p.whatsappOptInAt?.toISOString() ?? null,
      whatsappOptOutAt: p.whatsappOptOutAt?.toISOString() ?? null,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    };
  }
}
