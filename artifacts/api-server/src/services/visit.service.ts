import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import {
  db,
  visitsTable,
  visitWaiversTable,
  visitEventsTable,
  financialEventsTable,
  cashTransactionsTable,
  patientsTable,
  clinicsTable,
} from "@workspace/db";
import {
  canAccessFinance,
  canCollectPayment,
  canVoidPayment,
  canWaivePayment,
} from "../lib/access-policy.js";
import {
  decidePayment,
  decideQueue,
  decideRevokeWaiver,
  decideVoid,
  decideWaiver,
  normaliseReason,
  VisitGateError,
  type VisitStatus,
} from "../lib/visit-gate.js";

/**
 * PR B: the visit-linked queue gate, payments and waivers.
 *
 * Everything here is behind `VISITS_GATE_ENABLED` (see `visitGateEnabled`).
 * With the flag closed the API behaves exactly as it does today; with it open,
 * an arrival opens a visit, the gate decides whether the visit may be queued,
 * and money and waivers are recorded as audited actions on that visit.
 *
 * The database is the second line of defence: the deferred constraint trigger
 * `visits_condition_invariant` refuses to commit a queued visit that carries
 * neither a paid cash row nor an active waiver for that same visit. The
 * decisions in `lib/visit-gate.ts` exist so the desk sees a clear 409 code
 * before anything is written.
 */

export interface VisitActor {
  id: string;
  role: string;
  /** Founding owner of the clinic; resolved here when omitted. */
  isFounder?: boolean;
  /** True when the request arrives through a support session (read-only or escalated). */
  supportSession?: boolean;
}

export function visitGateEnabled(): boolean {
  const raw = (process.env.VISITS_GATE_ENABLED ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** The founding owner is owner-level; nobody else is. */
export async function resolveOwner(
  tx: any,
  clinicId: string,
  actor: VisitActor,
): Promise<boolean> {
  if (actor.isFounder !== undefined) return actor.isFounder;
  const [clinic] = await tx
    .select({ ownerId: clinicsTable.ownerId })
    .from(clinicsTable)
    .where(eq(clinicsTable.id, clinicId))
    .limit(1);
  return clinic?.ownerId === actor.id;
}

function todayInZone(timeZone: string): string {
  // en-CA renders as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
}

async function loadVisit(tx: any, clinicId: string, visitId: string) {
  const [visit] = await tx
    .select()
    .from(visitsTable)
    .where(and(eq(visitsTable.id, visitId), eq(visitsTable.clinicId, clinicId)))
    .limit(1);
  return visit ?? null;
}

/**
 * Loads a visit and locks the row, so two concurrent money actions on the same
 * visit serialize instead of both passing the decision.
 */
async function loadVisitForUpdate(tx: any, clinicId: string, visitId: string) {
  const [visit] = await tx
    .select()
    .from(visitsTable)
    .where(and(eq(visitsTable.id, visitId), eq(visitsTable.clinicId, clinicId)))
    .limit(1)
    .for("update");
  return visit ?? null;
}

async function paidCashForVisit(tx: any, visitId: string) {
  const [row] = await tx
    .select()
    .from(cashTransactionsTable)
    .where(
      and(
        eq(cashTransactionsTable.visitId, visitId),
        eq(cashTransactionsTable.status, "paid"),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function anyCashForVisit(tx: any, visitId: string) {
  const [row] = await tx
    .select({ id: cashTransactionsTable.id })
    .from(cashTransactionsTable)
    .where(eq(cashTransactionsTable.visitId, visitId))
    .limit(1);
  return row ?? null;
}

async function activeWaiverForVisit(tx: any, visitId: string) {
  const [row] = await tx
    .select()
    .from(visitWaiversTable)
    .where(
      and(
        eq(visitWaiversTable.visitId, visitId),
        sql`${visitWaiversTable.revokedAt} IS NULL`,
      ),
    )
    .limit(1);
  return row ?? null;
}

async function logFinancialEvent(
  tx: any,
  input: {
    clinicId: string;
    patientId: string;
    visitId: string;
    shiftDate: string | null;
    action: string;
    amount?: string | null;
    reason?: string | null;
    actor: VisitActor;
    details?: Record<string, unknown>;
  },
) {
  await tx.insert(financialEventsTable).values({
    id: randomUUID(),
    clinicId: input.clinicId,
    scope: "visit",
    patientId: input.patientId,
    visitId: input.visitId,
    action: input.action,
    amount: input.amount ?? null,
    reason: input.reason ?? null,
    shiftDate: input.shiftDate,
    actorId: input.actor.id,
    actorKind: "member",
    // Derived by trigger from users.clinic_id; the column is NOT NULL.
    actorClinicId: input.clinicId,
    details: input.details ?? {},
  });
}

async function logVisitEvent(
  tx: any,
  input: {
    clinicId: string;
    visitId: string;
    eventType: string;
    actor: VisitActor;
    details?: Record<string, unknown>;
  },
) {
  await tx.insert(visitEventsTable).values({
    id: randomUUID(),
    clinicId: input.clinicId,
    visitId: input.visitId,
    eventType: input.eventType,
    actorId: input.actor.id,
    actorKind: "member",
    details: input.details ?? {},
  });
}

/**
 * The arrival path in PatientService writes the cash row itself (it has the
 * appointment, price and patient in hand). This is the audit half of that
 * write: the same append-only event the visit endpoint records.
 */
export async function logArrivalPayment(
  tx: any,
  input: {
    clinicId: string;
    patientId: string;
    visitId: string;
    shiftDate: string;
    amount: string;
    actor: VisitActor;
  },
) {
  await logFinancialEvent(tx, {
    clinicId: input.clinicId,
    patientId: input.patientId,
    visitId: input.visitId,
    shiftDate: input.shiftDate,
    action: "payment_recorded",
    amount: input.amount,
    reason: null,
    actor: input.actor,
    details: { source: "register-and-queue" },
  });
  await logVisitEvent(tx, {
    clinicId: input.clinicId,
    visitId: input.visitId,
    eventType: "payment_recorded",
    actor: input.actor,
    details: { amount: input.amount },
  });
}

export const VisitService = {
  /**
   * Opens the arrival visit, or returns the patient's open visit for today.
   * A visit from an earlier day stays open and blocks a new one until it is
   * cancelled (no auto-cancel, no guessing).
   */
  async openOrGetVisitForArrival(
    tx: any,
    input: {
      clinicId: string;
      patientId: string;
      appointmentId?: string | null;
      visitType: string;
      assignedDoctorId?: string | null;
      actor: VisitActor;
    },
  ) {
    const [clinic] = await tx
      .select({ timeZone: clinicsTable.timeZone })
      .from(clinicsTable)
      .where(eq(clinicsTable.id, input.clinicId))
      .limit(1);
    if (!clinic) throw new VisitGateError("invalid_state", 404, "Clinic not found");
    const zone = clinic.timeZone ?? "Africa/Cairo";

    const [existing] = await tx
      .select()
      .from(visitsTable)
      .where(
        and(
          eq(visitsTable.clinicId, input.clinicId),
          eq(visitsTable.patientId, input.patientId),
          sql`${visitsTable.status} IN ('open','queued','in_progress')`,
        ),
      )
      .orderBy(sql`${visitsTable.openedAt} DESC`)
      .limit(1)
      .for("update");

    if (existing) {
      if (existing.status !== "open") {
        throw new VisitGateError(
          "already_queued",
          409,
          "This patient already has an active visit in the queue",
        );
      }
      if (String(existing.localDay) !== todayInZone(zone)) {
        throw new VisitGateError(
          "visit_not_today",
          409,
          "This patient has an open visit from an earlier day. Cancel it before opening a new one.",
        );
      }
      // An open visit that already carries a ledger row belongs to an arrival
      // that is being paid or reconciled. A patient who comes back gets a new
      // visit of their own; nothing is reused across two arrivals.
      if (await anyCashForVisit(tx, existing.id)) {
        // fall through to opening a new visit for this arrival
      } else {
        return { visit: existing, created: false };
      }
    }

    const [created] = await tx
      .insert(visitsTable)
      .values({
        id: randomUUID(),
        clinicId: input.clinicId,
        patientId: input.patientId,
        appointmentId: input.appointmentId ?? null,
        visitType: input.visitType,
        assignedDoctorId: input.assignedDoctorId ?? null,
        status: "open",
        openedBy: input.actor.id,
        openedByKind: "member",
        timeZoneAtOpen: zone,
        localDay: todayInZone(zone),
        source: "api",
      })
      .returning();
    return { visit: created, created: true };
  },

  /** POST /patients/:patientId/visits - opens (or returns) today's visit. */
  async openVisit(input: {
    clinicId: string;
    patientId: string;
    visitType?: string;
    assignedDoctorId?: string | null;
    actor: VisitActor;
  }) {
    return db.transaction(async (tx: any) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.clinicId}))`);
      const [patient] = await tx
        .select()
        .from(patientsTable)
        .where(
          and(
            eq(patientsTable.id, input.patientId),
            eq(patientsTable.clinicId, input.clinicId),
          ),
        )
        .limit(1);
      if (!patient) throw new VisitGateError("visit_not_found", 404, "Patient not found");
      return this.openOrGetVisitForArrival(tx, {
        clinicId: input.clinicId,
        patientId: input.patientId,
        visitType: input.visitType ?? patient.visitType ?? "New Consultation",
        assignedDoctorId: input.assignedDoctorId ?? patient.assignedDoctorId ?? null,
        actor: input.actor,
      });
    });
  },

  /**
   * The gate itself. Reads the visit's condition from the database and returns
   * the decision. `paymentStatus` is the status the caller is about to write,
   * so an arrival that collects cash passes without a second round trip.
   */
  async checkQueueCondition(
    tx: any,
    input: { visitId: string; paymentStatus: string | null; willRecordPayment?: boolean },
  ) {
    const condition = await this.queueConditionFor(tx, input.visitId);
    return decideQueue({
      visitStatus: condition.visitStatus,
      paymentStatus: input.paymentStatus,
      // A paid row this request is about to write counts, so an arrival that
      // collects cash is not refused for the row not existing yet.
      paidCashLinkedToVisit: condition.paidCash || !!input.willRecordPayment,
      activeWaiver: condition.waiver,
    });
  },

  /** The visit's current queue condition, read in one place. */
  async queueConditionFor(tx: any, visitId: string) {
    const visit = await loadVisitById(tx, visitId);
    const paidCash = await paidCashForVisit(tx, visitId);
    const waiver = await activeWaiverForVisit(tx, visitId);
    return {
      visitStatus: (visit?.status ?? null) as VisitStatus | null,
      paidCash: !!paidCash,
      waiver: !!waiver,
    };
  },

  /** Moves an open visit into the queue (T1). */
  async queueVisit(tx: any, input: { clinicId: string; visitId: string; actor: VisitActor }) {
    const [updated] = await tx
      .update(visitsTable)
      .set({ status: "queued", queuedAt: new Date() })
      .where(
        and(
          eq(visitsTable.id, input.visitId),
          eq(visitsTable.clinicId, input.clinicId),
        ),
      )
      .returning();
    if (!updated) throw new VisitGateError("visit_not_found", 404, "Visit not found");
    await logVisitEvent(tx, {
      clinicId: input.clinicId,
      visitId: input.visitId,
      eventType: "queued",
      actor: input.actor,
    });
    return updated;
  },

  /** POST /visits/:visitId/payments - record money without changing the status. */
  async recordPayment(
    tx: any,
    input: {
      clinicId: string;
      visitId: string;
      amount: number;
      method?: string | null;
      reference?: string | null;
      actor: VisitActor;
    },
  ) {
    const visit = await loadVisitForUpdate(tx, input.clinicId, input.visitId);
    const isFounder = await resolveOwner(tx, input.clinicId, input.actor);
    const decision = decidePayment({
      canCollect: canCollectPayment(input.actor.role) || isFounder,
      amount: input.amount,
      visitStatus: (visit?.status ?? null) as VisitStatus | null,
    });
    if (!decision.ok) throw decision.error;

    // One row per visit, and a paid visit is not collected twice. A second
    // collection needs the first one voided.
    if (await paidCashForVisit(tx, input.visitId)) {
      throw new VisitGateError("already_paid", 409, "This visit is already recorded as paid");
    }
    const amount = Number(input.amount).toFixed(2);
    const existing = await paidCashForVisit(tx, input.visitId);
    let cash;
    if (existing) {
      // Re-collecting after a void reuses the same row; the ledger keeps one
      // row per visit (unique (clinic_id, visit_id)) and the event log keeps
      // the history.
      [cash] = await tx
        .update(cashTransactionsTable)
        .set({
          status: "paid",
          amount,
          paymentMethod: input.method ?? existing.paymentMethod ?? "cash",
          collectedBy: input.actor.id,
          paymentReference: input.reference ?? null,
          updatedAt: new Date(),
        })
        .where(eq(cashTransactionsTable.id, existing.id))
        .returning();
    } else {
      [cash] = await tx
        .insert(cashTransactionsTable)
        .values({
          id: randomUUID(),
          clinicId: input.clinicId,
          patientId: visit.patientId,
          visitId: input.visitId,
          doctorId: visit.assignedDoctorId ?? null,
          collectedBy: input.actor.id,
          visitType: visit.visitType,
          amount,
          status: "paid",
          paymentMethod: input.method ?? "cash",
          shiftDate: String(visit.localDay),
        })
        .returning();
    }
    await logFinancialEvent(tx, {
      clinicId: input.clinicId,
      patientId: visit.patientId,
      visitId: input.visitId,
      shiftDate: String(visit.localDay),
      action: "payment_recorded",
      amount,
      reason: null,
      actor: input.actor,
      details: { method: input.method ?? "cash", cashTransactionId: cash.id },
    });
    await logVisitEvent(tx, {
      clinicId: input.clinicId,
      visitId: input.visitId,
      eventType: "payment_recorded",
      actor: input.actor,
      details: { amount },
    });
    return cash;
  },

  /** POST /visits/:visitId/payments/void - owner only, audited. */
  async voidPayment(
    tx: any,
    input: { clinicId: string; visitId: string; reason?: string | null; actor: VisitActor },
  ) {
    const visit = await loadVisitForUpdate(tx, input.clinicId, input.visitId);
    const isFounder = await resolveOwner(tx, input.clinicId, input.actor);
    const paidCash = visit ? await paidCashForVisit(tx, input.visitId) : null;
    const decision = decideVoid({
      isOwner: canVoidPayment(isFounder, input.actor.supportSession === true),
      isSupportSession: input.actor.supportSession === true,
      visitStatus: (visit?.status ?? null) as VisitStatus | null,
      hasPaidCash: !!paidCash,
    });
    if (!decision.ok) throw decision.error;

    const [voided] = await tx
      .update(cashTransactionsTable)
      .set({ status: "unpaid", updatedAt: new Date() })
      .where(eq(cashTransactionsTable.id, paidCash.id))
      .returning();
    await logFinancialEvent(tx, {
      clinicId: input.clinicId,
      patientId: visit.patientId,
      visitId: input.visitId,
      shiftDate: String(visit.localDay),
      action: "payment_voided",
      amount: paidCash.amount,
      reason: normaliseReason(input.reason) || null,
      actor: input.actor,
      details: { cashTransactionId: paidCash.id },
    });
    await logVisitEvent(tx, {
      clinicId: input.clinicId,
      visitId: input.visitId,
      eventType: "payment_voided",
      actor: input.actor,
    });
    return voided;
  },

  /** POST /visits/:visitId/waivers - owner only, 3-200 char reason, audited. */
  async createWaiver(
    tx: any,
    input: {
      clinicId: string;
      visitId: string;
      reason: unknown;
      queue?: boolean;
      actor: VisitActor;
    },
  ) {
    const visit = await loadVisitForUpdate(tx, input.clinicId, input.visitId);
    const isFounder = await resolveOwner(tx, input.clinicId, input.actor);
    const existing = visit ? await activeWaiverForVisit(tx, input.visitId) : null;
    const decision = decideWaiver({
      isOwner: canWaivePayment(isFounder, input.actor.supportSession === true),
      isSupportSession: input.actor.supportSession === true,
      reason: input.reason,
      visitStatus: (visit?.status ?? null) as VisitStatus | null,
      activeWaiver: !!existing,
    });
    if (!decision.ok) throw decision.error;

    const reason = normaliseReason(input.reason);
    const [waiver] = await tx
      .insert(visitWaiversTable)
      .values({
        id: randomUUID(),
        clinicId: input.clinicId,
        patientId: visit.patientId,
        visitId: input.visitId,
        reason,
        waivedBy: input.actor.id,
        waivedByKind: "member",
      })
      .returning();
    await logFinancialEvent(tx, {
      clinicId: input.clinicId,
      patientId: visit.patientId,
      visitId: input.visitId,
      shiftDate: String(visit.localDay),
      action: "waiver_created",
      amount: null,
      reason,
      actor: input.actor,
      details: { waiverId: waiver.id },
    });
    await logVisitEvent(tx, {
      clinicId: input.clinicId,
      visitId: input.visitId,
      eventType: "waiver_created",
      actor: input.actor,
      details: { waiverId: waiver.id },
    });

    // The patient row is the legacy mirror the UI still reads. A waived visit
    // is `free` there, and no zero-value cash row is ever created.
    await tx
      .update(patientsTable)
      .set({ paymentStatus: "free", paymentAmount: "0.00" })
      .where(
        and(
          eq(patientsTable.id, visit.patientId),
          eq(patientsTable.clinicId, input.clinicId),
        ),
      );

    if (input.queue) {
      const gate = decideQueue({
        visitStatus: "open",
        paymentStatus: "free",
        paidCashLinkedToVisit: false,
        activeWaiver: true,
      });
      if (!gate.ok) throw gate.error;
      await this.queueVisit(tx, {
        clinicId: input.clinicId,
        visitId: input.visitId,
        actor: input.actor,
      });
    }
    return waiver;
  },

  /** POST /visits/:visitId/waivers/:waiverId/revoke - owner only, audited. */
  async revokeWaiver(
    tx: any,
    input: {
      clinicId: string;
      visitId: string;
      waiverId: string;
      reason: unknown;
      actor: VisitActor;
    },
  ) {
    const visit = await loadVisitForUpdate(tx, input.clinicId, input.visitId);
    const isFounder = await resolveOwner(tx, input.clinicId, input.actor);
    const active = visit ? await activeWaiverForVisit(tx, input.visitId) : null;
    const decision = decideRevokeWaiver({
      isOwner: canWaivePayment(isFounder, input.actor.supportSession === true),
      isSupportSession: input.actor.supportSession === true,
      reason: input.reason,
      visitStatus: (visit?.status ?? null) as VisitStatus | null,
      activeWaiver: !!active && active.id === input.waiverId,
    });
    if (!decision.ok) throw decision.error;

    const reason = normaliseReason(input.reason);
    const [revoked] = await tx
      .update(visitWaiversTable)
      .set({
        revokedAt: new Date(),
        revokedBy: input.actor.id,
        revokedByKind: "member",
        revokeReason: reason,
      })
      .where(eq(visitWaiversTable.id, input.waiverId))
      .returning();
    await logFinancialEvent(tx, {
      clinicId: input.clinicId,
      patientId: visit.patientId,
      visitId: input.visitId,
      shiftDate: String(visit.localDay),
      action: "waiver_revoked",
      amount: null,
      reason,
      actor: input.actor,
      details: { waiverId: input.waiverId },
    });
    await logVisitEvent(tx, {
      clinicId: input.clinicId,
      visitId: input.visitId,
      eventType: "waiver_revoked",
      actor: input.actor,
      details: { waiverId: input.waiverId },
    });
    return revoked;
  },

  /** Reads a visit with its current condition, for GET /visits/:visitId. */
  async getVisit(clinicId: string, visitId: string) {
    const visit = await loadVisit(db, clinicId, visitId);
    if (!visit) throw new VisitGateError("visit_not_found", 404, "Visit not found");
    const paidCash = await paidCashForVisit(db, visitId);
    const waiver = await activeWaiverForVisit(db, visitId);
    return {
      ...visit,
      condition: {
        paidCashLinkedToVisit: !!paidCash,
        activeWaiver: !!waiver,
        queueable: decideQueue({
          visitStatus: visit.status as VisitStatus,
          paymentStatus: paidCash ? "paid" : waiver ? "free" : "unpaid",
          paidCashLinkedToVisit: !!paidCash,
          activeWaiver: !!waiver,
        }).ok,
      },
    };
  },
};

async function loadVisitById(tx: any, visitId: string) {
  const [visit] = await tx
    .select()
    .from(visitsTable)
    .where(eq(visitsTable.id, visitId))
    .limit(1);
  return visit ?? null;
}
