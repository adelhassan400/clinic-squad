import { eq, and, sql, count } from "drizzle-orm";
import { db, appointmentsTable, patientsTable, usersTable, clinicServicesTable, Appointment } from "@workspace/db";
import { randomUUID } from "crypto";
import { AppointmentRecoveryService } from "./appointment-recovery.service.js";
import { appointmentCancellationDecision } from "../lib/appointment-cancellation-policy.js";

export interface AppointmentFilters {
  date?: string;
  status?: string;
  page?: number;
  limit?: number;
}

async function validateDoctorAndService(tx: any, clinicId: string, doctorId?: string | null, serviceId?: string | null) {
  if (doctorId) {
    const [doctor] = await tx.select({ id: usersTable.id }).from(usersTable).where(and(eq(usersTable.id, doctorId), eq(usersTable.clinicId, clinicId))).limit(1);
    if (!doctor) throw new Error("Doctor not found");
  }
  if (serviceId) {
    const [service] = await tx.select({ id: clinicServicesTable.id, durationMinutes: clinicServicesTable.durationMinutes, defaultFee: clinicServicesTable.defaultFee }).from(clinicServicesTable).where(and(eq(clinicServicesTable.id, serviceId), eq(clinicServicesTable.clinicId, clinicId), eq(clinicServicesTable.active, true))).limit(1);
    if (!service) throw new Error("Service not found");
    return service;
  }
  return null;
}

export class AppointmentService {
  static async listAppointments(clinicId: string, filters: AppointmentFilters) {
    const { date, status, page = 1, limit = 20 } = filters;
    const offset = (page - 1) * limit;

    const conditions = [eq(appointmentsTable.clinicId, clinicId)];
    if (date) conditions.push(eq(appointmentsTable.date, date));
    if (status) conditions.push(eq(appointmentsTable.status, status));

    const whereClause = and(...conditions)!;

    // 1. Get total count for pagination
    const [countResult] = await db
      .select({ value: count() })
      .from(appointmentsTable)
      .where(whereClause);
    
    const total = countResult.value;

    // 2. Optimized join to get appointments and patient visit types in one query
    const data = await db
      .select({
        appointment: appointmentsTable,
        patientVisitType: patientsTable.visitType,
      })
      .from(appointmentsTable)
      .leftJoin(patientsTable, eq(appointmentsTable.patientId, patientsTable.id))
      .where(whereClause)
      .limit(limit)
      .offset(offset)
      .orderBy(sql`${appointmentsTable.date} DESC, ${appointmentsTable.time} DESC`);

    return {
      data: data.map(({ appointment, patientVisitType }: { appointment: Appointment; patientVisitType: string | null }) => 
        this.serialize(appointment, patientVisitType)
      ),
      total,
      page,
      limit,
    };
  }

  static async createAppointment(clinicId: string, data: {
    patientId: string;
    date: Date | string;
    time: string;
    type: string;
    notes?: string | null;
    fee?: number | null;
    doctorId?: string | null;
    serviceId?: string | null;
    durationMinutes?: number | null;
    bookingSource?: string;
  }) {
    const created = await db.transaction(async (tx: any) => {
      // Get patient details within transaction
      const [patient] = await tx
        .select()
        .from(patientsTable)
        .where(and(eq(patientsTable.id, data.patientId), eq(patientsTable.clinicId, clinicId)))
        .limit(1);

      if (!patient) throw new Error("Patient not found");
      const service = await validateDoctorAndService(tx, clinicId, data.doctorId ?? patient.assignedDoctorId, data.serviceId);

      const id = randomUUID();
      const dateStr = data.date instanceof Date ? data.date.toISOString().split('T')[0] : data.date;

      await tx.insert(appointmentsTable).values({
        id,
        clinicId,
        patientId: data.patientId,
        patientName: patient.name,
        date: dateStr,
        time: data.time,
        type: data.type,
        notes: data.notes ?? null,
        fee: data.fee?.toString() ?? service?.defaultFee ?? null,
        status: "scheduled",
        doctorId: data.doctorId ?? patient.assignedDoctorId ?? null,
        serviceId: data.serviceId ?? null,
        durationMinutes: data.durationMinutes ?? service?.durationMinutes ?? null,
        bookingSource: data.bookingSource ?? "manual",
      });

      const [newAppt] = await tx
        .select()
        .from(appointmentsTable)
        .where(eq(appointmentsTable.id, id))
        .limit(1);

      return { appointment: newAppt, patientVisitType: patient.visitType ?? null };
    });
    await AppointmentRecoveryService.scheduleForAppointment(created.appointment);
    const [refreshed] = await db
      .select()
      .from(appointmentsTable)
      .where(eq(appointmentsTable.id, created.appointment.id))
      .limit(1);
    return this.serialize(refreshed ?? created.appointment, created.patientVisitType);
  }

  static async updateAppointment(clinicId: string, appointmentId: string, updates: Partial<{
    status: string;
    date: Date | string;
    time: string;
    notes: string | null;
    fee: number | null;
    doctorId: string | null;
    serviceId: string | null;
    durationMinutes: number | null;
    cancellationReason: string | null;
  }>) {
    const result = await db.transaction(async (tx: any) => {
      const [before] = await tx
        .select()
        .from(appointmentsTable)
        .where(and(eq(appointmentsTable.id, appointmentId), eq(appointmentsTable.clinicId, clinicId)))
        .limit(1);
      if (!before) throw new Error("Appointment not found");
      if (updates.status === "cancelled") {
        const decision = appointmentCancellationDecision(before.status);
        if (!decision.allowed) {
          const error = new Error(
            "Only a scheduled appointment can be cancelled.",
          ) as Error & { code?: string };
          error.code = decision.code;
          throw error;
        }
      }
      await validateDoctorAndService(tx, clinicId, updates.doctorId, updates.serviceId);
      const dbUpdates: Record<string, any> = {};
      if (updates.status !== undefined) dbUpdates.status = updates.status;
      if (updates.date !== undefined) {
        dbUpdates.date = updates.date instanceof Date ? updates.date.toISOString().split('T')[0] : updates.date;
      }
      if (updates.time !== undefined) dbUpdates.time = updates.time;
      if (updates.notes !== undefined) dbUpdates.notes = updates.notes;
      if (updates.fee !== undefined) dbUpdates.fee = updates.fee?.toString() ?? null;
      if (updates.doctorId !== undefined) dbUpdates.doctorId = updates.doctorId;
      if (updates.serviceId !== undefined) dbUpdates.serviceId = updates.serviceId;
      if (updates.durationMinutes !== undefined) dbUpdates.durationMinutes = updates.durationMinutes;
      if (updates.cancellationReason !== undefined) dbUpdates.cancellationReason = updates.cancellationReason;
      if (updates.status === "cancelled" && before.status !== "cancelled") {
        dbUpdates.cancelledAt = new Date();
        dbUpdates.cancellationReason = updates.cancellationReason ?? "clinic_cancelled";
      }
      if (updates.status && updates.status !== "cancelled" && before.status === "cancelled") {
        dbUpdates.cancelledAt = null;
        dbUpdates.cancellationReason = null;
      }

      await tx
        .update(appointmentsTable)
        .set(dbUpdates)
        .where(and(eq(appointmentsTable.id, appointmentId), eq(appointmentsTable.clinicId, clinicId)));

      const [appt] = await tx
        .select()
        .from(appointmentsTable)
        .where(eq(appointmentsTable.id, appointmentId))
        .limit(1);

      if (!appt) throw new Error("Appointment not found");

      const [patient] = await tx
        .select({ visitType: patientsTable.visitType })
        .from(patientsTable)
        .where(eq(patientsTable.id, appt.patientId))
        .limit(1);

      return { before, appointment: appt, patientVisitType: patient?.visitType ?? null };
    });

    if (result.appointment.status === "cancelled") {
      // Also run for an idempotent repeat cancellation. If recovery failed
      // after the first status commit, retrying the same cancel request is
      // the safe way to create the missing offer/task; the recovery service
      // deduplicates active offers and pending no-match exceptions.
      await AppointmentRecoveryService.handleAppointmentCancelled(result.appointment);
    } else if (result.appointment.status === "scheduled") {
      await AppointmentRecoveryService.scheduleForAppointment(result.appointment);
    } else {
      await AppointmentRecoveryService.cancelTasksForAppointment(clinicId, appointmentId);
    }
    const [refreshed] = await db
      .select()
      .from(appointmentsTable)
      .where(eq(appointmentsTable.id, appointmentId))
      .limit(1);
    return this.serialize(refreshed ?? result.appointment, result.patientVisitType);
  }

  static async deleteAppointment(clinicId: string, appointmentId: string) {
    await AppointmentRecoveryService.cancelTasksForAppointment(clinicId, appointmentId);
    await db
      .delete(appointmentsTable)
      .where(and(eq(appointmentsTable.id, appointmentId), eq(appointmentsTable.clinicId, clinicId)));
  }

  private static serialize(a: Appointment, patientVisitType: string | null) {
    return {
      id: a.id,
      clinicId: a.clinicId,
      patientId: a.patientId,
      patientName: a.patientName,
      patientVisitType,
      date: a.date,
      time: a.time,
      status: a.status,
      type: a.type,
      notes: a.notes,
      fee: a.fee ? parseFloat(a.fee) : null,
      doctorId: a.doctorId,
      serviceId: a.serviceId,
      durationMinutes: a.durationMinutes,
      confirmationStatus: a.confirmationStatus,
      confirmationSentAt: a.confirmationSentAt?.toISOString() ?? null,
      confirmationRespondedAt: a.confirmationRespondedAt?.toISOString() ?? null,
      bookingSource: a.bookingSource,
      recoveredFromAppointmentId: a.recoveredFromAppointmentId,
      cancelledAt: a.cancelledAt?.toISOString() ?? null,
      cancellationReason: a.cancellationReason,
      createdAt: a.createdAt.toISOString(),
    };
  }
}
