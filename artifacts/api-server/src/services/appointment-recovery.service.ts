import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import {
  appointmentRecoverySettingsTable,
  appointmentRecoveryTasksTable,
  appointmentSlotOffersTable,
  appointmentsTable,
  cancellationWaitlistEntriesTable,
  clinicServicesTable,
  clinicsTable,
  db,
  patientsTable,
  usersTable,
  whatsappMessagesTable,
  type Appointment,
  type AppointmentRecoverySettings,
} from "@workspace/db";
import {
  appointmentDateTime,
  buildRecoverySettingsValues,
  confirmationDueAt,
  dateInTimeZone,
  decodeRecoveryButtonPayload,
  hasAppointmentRecoveryEntitlement,
  RECOVERY_MONTHLY_UTILITY_LIMIT,
  RECOVERY_OVERAGE_PRICE_EGP,
  normalizeRecoveryAction,
  normalizeWhatsappPhone,
  rankWaitlistCandidates,
  RECOVERY_DEFAULT_SETTINGS,
  recoveryRetryDelayMinutes,
} from "../lib/appointment-recovery-policy.js";
import { getWhatsappProvider } from "./whatsapp-provider.js";

const DEFAULT_SETTINGS = RECOVERY_DEFAULT_SETTINGS;

function serializeDates<T extends Record<string, any>>(row: T): T {
  const out: Record<string, any> = { ...row };
  for (const [key, value] of Object.entries(out)) {
    if (value instanceof Date) out[key] = value.toISOString();
  }
  return out as T;
}

export class AppointmentRecoveryService {
  static async getSettings(clinicId: string) {
    const [row] = await db
      .select()
      .from(appointmentRecoverySettingsTable)
      .where(eq(appointmentRecoverySettingsTable.clinicId, clinicId))
      .limit(1);
    return serializeDates(row ?? { clinicId, ...DEFAULT_SETTINGS, createdAt: null, updatedAt: null });
  }

  static async updateSettings(
    clinicId: string,
    input: Partial<typeof DEFAULT_SETTINGS> & Record<string, unknown>,
  ) {
    const values = buildRecoverySettingsValues(
      clinicId,
      input,
      process.env.WHATSAPP_PROVIDER === "meta",
    );
    const [row] = await db
      .insert(appointmentRecoverySettingsTable)
      .values(values)
      .onConflictDoUpdate({
        target: appointmentRecoverySettingsTable.clinicId,
        set: {
          enabled: values.enabled,
          confirmationLeadHours: values.confirmationLeadHours,
          finalReminderLeadHours: values.finalReminderLeadHours,
          offerHoldMinutes: values.offerHoldMinutes,
          quietHoursStart: values.quietHoursStart,
          quietHoursEnd: values.quietHoursEnd,
          whatsappProvider: values.whatsappProvider,
          whatsappSenderId: values.whatsappSenderId,
          updatedAt: new Date(),
        },
      })
      .returning();
    return serializeDates(row);
  }

  static async listServices(clinicId: string) {
    const rows = await db
      .select()
      .from(clinicServicesTable)
      .where(eq(clinicServicesTable.clinicId, clinicId))
      .orderBy(asc(clinicServicesTable.name));
    return rows.map((row: any) => serializeDates({ ...row, defaultFee: row.defaultFee ? Number(row.defaultFee) : null }));
  }

  static async createService(clinicId: string, input: any) {
    const [row] = await db
      .insert(clinicServicesTable)
      .values({
        id: randomUUID(),
        clinicId,
        name: input.name,
        durationMinutes: input.durationMinutes ?? 30,
        defaultFee: input.defaultFee?.toString() ?? null,
        recallAfterDays: input.recallAfterDays ?? null,
        active: input.active ?? true,
      })
      .returning();
    return serializeDates({ ...row, defaultFee: row.defaultFee ? Number(row.defaultFee) : null });
  }

  static async updateService(clinicId: string, serviceId: string, input: any) {
    const patch: Record<string, any> = { updatedAt: new Date() };
    for (const key of ["name", "durationMinutes", "recallAfterDays", "active"]) {
      if (input[key] !== undefined) patch[key] = input[key];
    }
    if (input.defaultFee !== undefined) patch.defaultFee = input.defaultFee?.toString() ?? null;
    const [row] = await db
      .update(clinicServicesTable)
      .set(patch)
      .where(and(eq(clinicServicesTable.id, serviceId), eq(clinicServicesTable.clinicId, clinicId)))
      .returning();
    if (!row) throw new Error("Service not found");
    return serializeDates({ ...row, defaultFee: row.defaultFee ? Number(row.defaultFee) : null });
  }

  static async listWaitlist(clinicId: string, status?: string) {
    const conditions = [eq(cancellationWaitlistEntriesTable.clinicId, clinicId)];
    if (status) conditions.push(eq(cancellationWaitlistEntriesTable.status, status));
    const rows = await db
      .select({
        entry: cancellationWaitlistEntriesTable,
        patientName: patientsTable.name,
        patientPhone: patientsTable.phone,
      })
      .from(cancellationWaitlistEntriesTable)
      .leftJoin(
        patientsTable,
        and(
          eq(cancellationWaitlistEntriesTable.patientId, patientsTable.id),
          eq(patientsTable.clinicId, clinicId),
        ),
      )
      .where(and(...conditions))
      .orderBy(desc(cancellationWaitlistEntriesTable.priority), asc(cancellationWaitlistEntriesTable.createdAt));
    return rows.map(({ entry, patientName, patientPhone }: any) =>
      serializeDates({ ...entry, patientName, patientPhone }),
    );
  }

  static async createWaitlistEntry(clinicId: string, createdBy: string, input: any) {
    const [patient] = await db
      .select({ id: patientsTable.id })
      .from(patientsTable)
      .where(and(eq(patientsTable.id, input.patientId), eq(patientsTable.clinicId, clinicId)))
      .limit(1);
    if (!patient) throw new Error("Patient not found");
    if (input.earliestDate && input.latestDate && input.latestDate < input.earliestDate) throw new Error("Latest date must be after earliest date");
    if (input.doctorId) {
      const [doctor] = await db.select({ id: usersTable.id }).from(usersTable).where(and(eq(usersTable.id, input.doctorId), eq(usersTable.clinicId, clinicId))).limit(1);
      if (!doctor) throw new Error("Doctor not found");
    }
    if (input.serviceId) {
      const [service] = await db
        .select({ id: clinicServicesTable.id, durationMinutes: clinicServicesTable.durationMinutes })
        .from(clinicServicesTable)
        .where(and(eq(clinicServicesTable.id, input.serviceId), eq(clinicServicesTable.clinicId, clinicId)))
        .limit(1);
      if (!service) throw new Error("Service not found");
      input.durationMinutes ??= service.durationMinutes;
    }
    const [row] = await db
      .insert(cancellationWaitlistEntriesTable)
      .values({
        id: randomUUID(),
        clinicId,
        patientId: input.patientId,
        doctorId: input.doctorId ?? null,
        serviceId: input.serviceId ?? null,
        durationMinutes: input.durationMinutes ?? 30,
        earliestDate: input.earliestDate ?? null,
        latestDate: input.latestDate ?? null,
        preferredTimeFrom: input.preferredTimeFrom ?? null,
        preferredTimeTo: input.preferredTimeTo ?? null,
        acceptsSameDay: input.acceptsSameDay ?? true,
        priority: input.priority ?? 0,
        status: "waiting",
        notes: input.notes ?? null,
        createdBy,
      })
      .returning();
    return serializeDates(row);
  }

  static async updateWaitlistEntry(clinicId: string, entryId: string, input: any) {
    if (input.earliestDate && input.latestDate && input.latestDate < input.earliestDate) throw new Error("Latest date must be after earliest date");
    if (input.doctorId) {
      const [doctor] = await db.select({ id: usersTable.id }).from(usersTable).where(and(eq(usersTable.id, input.doctorId), eq(usersTable.clinicId, clinicId))).limit(1);
      if (!doctor) throw new Error("Doctor not found");
    }
    if (input.serviceId) {
      const [service] = await db.select({ id: clinicServicesTable.id }).from(clinicServicesTable).where(and(eq(clinicServicesTable.id, input.serviceId), eq(clinicServicesTable.clinicId, clinicId))).limit(1);
      if (!service) throw new Error("Service not found");
    }
    const patch: Record<string, any> = { updatedAt: new Date() };
    for (const key of [
      "doctorId",
      "serviceId",
      "durationMinutes",
      "earliestDate",
      "latestDate",
      "preferredTimeFrom",
      "preferredTimeTo",
      "acceptsSameDay",
      "priority",
      "status",
      "notes",
    ]) {
      if (input[key] !== undefined) patch[key] = input[key];
    }
    const [row] = await db
      .update(cancellationWaitlistEntriesTable)
      .set(patch)
      .where(
        and(
          eq(cancellationWaitlistEntriesTable.id, entryId),
          eq(cancellationWaitlistEntriesTable.clinicId, clinicId),
        ),
      )
      .returning();
    if (!row) throw new Error("Waitlist entry not found");
    return serializeDates(row);
  }

  static async deleteWaitlistEntry(clinicId: string, entryId: string) {
    const rows = await db
      .delete(cancellationWaitlistEntriesTable)
      .where(
        and(
          eq(cancellationWaitlistEntriesTable.id, entryId),
          eq(cancellationWaitlistEntriesTable.clinicId, clinicId),
        ),
      )
      .returning({ id: cancellationWaitlistEntriesTable.id });
    if (!rows.length) throw new Error("Waitlist entry not found");
  }

  static async listTasks(clinicId: string, status = "pending") {
    const rows = await db
      .select()
      .from(appointmentRecoveryTasksTable)
      .where(
        and(
          eq(appointmentRecoveryTasksTable.clinicId, clinicId),
          eq(appointmentRecoveryTasksTable.status, status),
        ),
      )
      .orderBy(asc(appointmentRecoveryTasksTable.dueAt))
      .limit(200);
    return rows.map(serializeDates);
  }

  static async updateTask(clinicId: string, taskId: string, status: "completed" | "cancelled") {
    const [row] = await db
      .update(appointmentRecoveryTasksTable)
      .set({
        status,
        completedAt: status === "completed" ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(appointmentRecoveryTasksTable.id, taskId),
          eq(appointmentRecoveryTasksTable.clinicId, clinicId),
        ),
      )
      .returning();
    if (!row) throw new Error("Task not found");
    return serializeDates(row);
  }

  static async metrics(clinicId: string, from?: string, to?: string) {
    const conditions = [eq(appointmentsTable.clinicId, clinicId)];
    if (from) conditions.push(gte(appointmentsTable.date, from));
    if (to) conditions.push(lte(appointmentsTable.date, to));
    const appointments = await db.select().from(appointmentsTable).where(and(...conditions));
    const offers = await db
      .select()
      .from(appointmentSlotOffersTable)
      .where(eq(appointmentSlotOffersTable.clinicId, clinicId));
    const messages = await db
      .select()
      .from(whatsappMessagesTable)
      .where(eq(whatsappMessagesTable.clinicId, clinicId));
    const recovered = appointments.filter((a: Appointment) =>
      ["cancellation_waitlist", "recall"].includes(a.bookingSource),
    );
    return {
      appointments: appointments.length,
      confirmed: appointments.filter((a: Appointment) => a.confirmationStatus === "confirmed").length,
      cancelledByPatient: appointments.filter(
        (a: Appointment) => a.confirmationStatus === "cancelled_by_patient",
      ).length,
      noResponse: appointments.filter((a: Appointment) => a.confirmationStatus === "no_response").length,
      noShow: appointments.filter((a: Appointment) => a.status === "no_show").length,
      offers: offers.length,
      filledSlots: offers.filter((o: any) => o.status === "accepted").length,
      recoveredAppointments: recovered.length,
      estimatedRecoveredValue: recovered.reduce(
        (sum: number, a: Appointment) => sum + (a.fee ? Number(a.fee) : 0),
        0,
      ),
      monthlyUtilityLimit: RECOVERY_MONTHLY_UTILITY_LIMIT,
      overagePriceEgp: RECOVERY_OVERAGE_PRICE_EGP,
      monthlyUtilityUsed: messages.filter((m: any) =>
        m.direction === "outbound" &&
        ["sent", "delivered", "read"].includes(m.status) &&
        new Date(m.createdAt) >= new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)),
      ).length,
      queuedMessages: messages.filter((m: any) => m.status === "queued").length,
      sentMessages: messages.filter((m: any) => ["sent", "delivered", "read"].includes(m.status)).length,
      failedMessages: messages.filter((m: any) => m.status === "failed").length,
    };
  }

  static async entitlement(clinicId: string) {
    const [clinic] = await db
      .select({
        subscriptionStatus: clinicsTable.subscriptionStatus,
        trialEndDate: clinicsTable.trialEndDate,
      })
      .from(clinicsTable)
      .where(eq(clinicsTable.id, clinicId))
      .limit(1);
    return {
      entitled: hasAppointmentRecoveryEntitlement(clinic?.subscriptionStatus, clinic?.trialEndDate),
      subscriptionStatus: clinic?.subscriptionStatus ?? null,
      monthlyUtilityLimit: RECOVERY_MONTHLY_UTILITY_LIMIT,
      overagePriceEgp: RECOVERY_OVERAGE_PRICE_EGP,
    };
  }

  private static async settingsRow(clinicId: string): Promise<AppointmentRecoverySettings | null> {
    const [row] = await db
      .select()
      .from(appointmentRecoverySettingsTable)
      .where(eq(appointmentRecoverySettingsTable.clinicId, clinicId))
      .limit(1);
    return row ?? null;
  }

  static async scheduleForAppointment(appointment: Appointment) {
    const settings = await this.settingsRow(appointment.clinicId);
    if (!settings?.enabled || appointment.status !== "scheduled") return { scheduled: false };
    if (!(await this.entitlement(appointment.clinicId)).entitled) {
      return { scheduled: false, reason: "premium_required" };
    }
    const [patient] = await db
      .select()
      .from(patientsTable)
      .where(and(eq(patientsTable.id, appointment.patientId), eq(patientsTable.clinicId, appointment.clinicId)))
      .limit(1);
    if (!patient || patient.whatsappOptOutAt) {
      await db
        .update(appointmentsTable)
        .set({ confirmationStatus: patient?.whatsappOptOutAt ? "opted_out" : "not_sent" })
        .where(eq(appointmentsTable.id, appointment.id));
      return { scheduled: false, reason: patient?.whatsappOptOutAt ? "opted_out" : "patient_not_found" };
    }

    await db
      .update(appointmentRecoveryTasksTable)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(
        and(
          eq(appointmentRecoveryTasksTable.clinicId, appointment.clinicId),
          eq(appointmentRecoveryTasksTable.appointmentId, appointment.id),
          eq(appointmentRecoveryTasksTable.status, "pending"),
          inArray(appointmentRecoveryTasksTable.type, ["confirmation", "final_reminder", "no_response_check"]),
        ),
      );

    const [clinic] = await db
      .select({ timeZone: clinicsTable.timeZone })
      .from(clinicsTable)
      .where(eq(clinicsTable.id, appointment.clinicId))
      .limit(1);
    const timeZone = clinic?.timeZone ?? appointment.timeZoneAtBook ?? "Africa/Cairo";
    const confirmationDue = confirmationDueAt(
      appointment.date,
      appointment.time,
      settings.confirmationLeadHours,
      new Date(),
      timeZone,
      settings.quietHoursStart,
      settings.quietHoursEnd,
    );
    const finalDue = confirmationDueAt(
      appointment.date,
      appointment.time,
      settings.finalReminderLeadHours,
      new Date(),
      timeZone,
      settings.quietHoursStart,
      settings.quietHoursEnd,
    );
    const noResponseDue = confirmationDueAt(
      appointment.date,
      appointment.time,
      Math.min(4, settings.confirmationLeadHours),
      new Date(),
      timeZone,
    );
    await db.insert(appointmentRecoveryTasksTable).values([
      {
        id: randomUUID(),
        clinicId: appointment.clinicId,
        patientId: appointment.patientId,
        appointmentId: appointment.id,
        type: "confirmation",
        status: "pending",
        dueAt: confirmationDue,
        payload: { templateName: "appointment_confirmation_ar" },
      },
      {
        id: randomUUID(),
        clinicId: appointment.clinicId,
        patientId: appointment.patientId,
        appointmentId: appointment.id,
        type: "no_response_check",
        status: "pending",
        dueAt: noResponseDue,
        payload: { reason: "confirmation_no_response" },
      },
      {
        id: randomUUID(),
        clinicId: appointment.clinicId,
        patientId: appointment.patientId,
        appointmentId: appointment.id,
        type: "final_reminder",
        status: "pending",
        dueAt: finalDue,
        payload: { templateName: "appointment_final_reminder_ar" },
      },
    ]);
    await db
      .update(appointmentsTable)
      .set({ confirmationStatus: "queued", confirmationRespondedAt: null })
      .where(eq(appointmentsTable.id, appointment.id));
    return { scheduled: true };
  }

  static async cancelTasksForAppointment(
    clinicId: string,
    appointmentId: string,
    types?: string[],
  ) {
    const conditions = [
      eq(appointmentRecoveryTasksTable.clinicId, clinicId),
      eq(appointmentRecoveryTasksTable.appointmentId, appointmentId),
      eq(appointmentRecoveryTasksTable.status, "pending"),
    ];
    if (types?.length) {
      conditions.push(inArray(appointmentRecoveryTasksTable.type, types));
    }
    await db
      .update(appointmentRecoveryTasksTable)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(and(...conditions));
  }

  private static async recordCancellationException(
    appointment: Appointment,
    reason: string,
  ) {
    const pendingExceptions = await db
      .select()
      .from(appointmentRecoveryTasksTable)
      .where(
        and(
          eq(appointmentRecoveryTasksTable.clinicId, appointment.clinicId),
          eq(appointmentRecoveryTasksTable.appointmentId, appointment.id),
          eq(appointmentRecoveryTasksTable.type, "exception"),
          eq(appointmentRecoveryTasksTable.status, "pending"),
        ),
      );
    const existing = pendingExceptions.find(
      (task: any) => task.payload?.reason === reason,
    );
    if (existing) return existing.id;

    const id = randomUUID();
    await db.insert(appointmentRecoveryTasksTable).values({
      id,
      clinicId: appointment.clinicId,
      appointmentId: appointment.id,
      type: "exception",
      status: "pending",
      dueAt: new Date(),
      payload: { reason },
    });
    return id;
  }

  static async handleAppointmentCancelled(appointment: Appointment, excludeWaitlistEntryId?: string) {
    // Only the cancelled appointment's own reminders stop. A pending
    // slot_offer/exception is the recovery work itself and must survive an
    // idempotent repeat cancellation.
    await this.cancelTasksForAppointment(appointment.clinicId, appointment.id, [
      "confirmation",
      "final_reminder",
      "no_response_check",
    ]);
    const settings = await this.settingsRow(appointment.clinicId);
    if (!settings?.enabled) return { offered: false, reason: "disabled" };
    if (!(await this.entitlement(appointment.clinicId)).entitled) {
      return { offered: false, reason: "premium_required" };
    }

    const [activeOffer] = await db
      .select()
      .from(appointmentSlotOffersTable)
      .where(
        and(
          eq(appointmentSlotOffersTable.clinicId, appointment.clinicId),
          eq(appointmentSlotOffersTable.cancelledAppointmentId, appointment.id),
          eq(appointmentSlotOffersTable.status, "offered"),
        ),
      )
      .limit(1);
    if (activeOffer) return { offered: false, reason: "already_offered", offerId: activeOffer.id };

    const entryRows = await db
      .select({ entry: cancellationWaitlistEntriesTable, whatsappOptOutAt: patientsTable.whatsappOptOutAt })
      .from(cancellationWaitlistEntriesTable)
      .innerJoin(
        patientsTable,
        and(
          eq(cancellationWaitlistEntriesTable.patientId, patientsTable.id),
          eq(patientsTable.clinicId, appointment.clinicId),
        ),
      )
      .where(
        and(
          eq(cancellationWaitlistEntriesTable.clinicId, appointment.clinicId),
          eq(cancellationWaitlistEntriesTable.status, "waiting"),
        ),
      );
    const entries = entryRows
      .filter((row: any) => !row.whatsappOptOutAt && row.entry.id !== excludeWaitlistEntryId)
      .map((row: any) => row.entry);
    const [clinic] = await db
      .select({ timeZone: clinicsTable.timeZone })
      .from(clinicsTable)
      .where(eq(clinicsTable.id, appointment.clinicId))
      .limit(1);
    const timeZone = clinic?.timeZone ?? appointment.timeZoneAtBook ?? "Africa/Cairo";
    const today = dateInTimeZone(new Date(), timeZone);
    const [candidate] = rankWaitlistCandidates(entries, appointment, today);
    if (!candidate) {
      const taskId = await this.recordCancellationException(
        appointment,
        "cancelled_slot_no_waitlist_match",
      );
      return { offered: false, reason: "no_match", taskId };
    }

    const appointmentStart = appointmentDateTime(appointment.date, appointment.time, timeZone);
    const latestUsefulExpiry = new Date(appointmentStart.getTime() - 15 * 60 * 1000);
    const expiresAt = new Date(
      Math.min(Date.now() + settings.offerHoldMinutes * 60 * 1000, latestUsefulExpiry.getTime()),
    );
    if (expiresAt <= new Date()) {
      const taskId = await this.recordCancellationException(
        appointment,
        "cancelled_slot_too_close",
      );
      return { offered: false, reason: "slot_too_close", taskId };
    }
    const offerId = randomUUID();
    await db.transaction(async (tx: any) => {
      await tx.insert(appointmentSlotOffersTable).values({
        id: offerId,
        clinicId: appointment.clinicId,
        cancelledAppointmentId: appointment.id,
        waitlistEntryId: candidate.id,
        patientId: candidate.patientId,
        status: "offered",
        expiresAt,
      });
      await tx
        .update(cancellationWaitlistEntriesTable)
        .set({ status: "offered", updatedAt: new Date() })
        .where(eq(cancellationWaitlistEntriesTable.id, candidate.id));
      await tx
        .update(appointmentRecoveryTasksTable)
        .set({ status: "cancelled", updatedAt: new Date() })
        .where(
          and(
            eq(appointmentRecoveryTasksTable.clinicId, appointment.clinicId),
            eq(appointmentRecoveryTasksTable.appointmentId, appointment.id),
            eq(appointmentRecoveryTasksTable.type, "exception"),
            eq(appointmentRecoveryTasksTable.status, "pending"),
          ),
        );
      await tx.insert(appointmentRecoveryTasksTable).values({
        id: randomUUID(),
        clinicId: appointment.clinicId,
        patientId: candidate.patientId,
        appointmentId: appointment.id,
        waitlistEntryId: candidate.id,
        slotOfferId: offerId,
        type: "slot_offer",
        status: "pending",
        dueAt: new Date(),
        payload: { templateName: "appointment_slot_offer_ar", expiresAt: expiresAt.toISOString() },
      });
    });
    return { offered: true, offerId, waitlistEntryId: candidate.id };
  }

  static async expireOffers(clinicId?: string, now = new Date()) {
    const conditions = [
      eq(appointmentSlotOffersTable.status, "offered"),
      lte(appointmentSlotOffersTable.expiresAt, now),
    ];
    if (clinicId) conditions.push(eq(appointmentSlotOffersTable.clinicId, clinicId));
    const expired = await db
      .select()
      .from(appointmentSlotOffersTable)
      .where(and(...conditions))
      .limit(50);
    let count = 0;
    for (const offer of expired) {
      const [updated] = await db
        .update(appointmentSlotOffersTable)
        .set({ status: "expired", respondedAt: now, updatedAt: now })
        .where(
          and(
            eq(appointmentSlotOffersTable.id, offer.id),
            eq(appointmentSlotOffersTable.status, "offered"),
          ),
        )
        .returning();
      if (!updated) continue;
      count += 1;
      await db
        .update(cancellationWaitlistEntriesTable)
        .set({ status: "waiting", updatedAt: now })
        .where(eq(cancellationWaitlistEntriesTable.id, offer.waitlistEntryId));
      await this.cancelTasksForAppointment(offer.clinicId, offer.cancelledAppointmentId);
      const [cancelled] = await db
        .select()
        .from(appointmentsTable)
        .where(
          and(
            eq(appointmentsTable.id, offer.cancelledAppointmentId),
            eq(appointmentsTable.clinicId, offer.clinicId),
          ),
        )
        .limit(1);
      if (cancelled?.status === "cancelled") {
        await this.handleAppointmentCancelled(cancelled, offer.waitlistEntryId);
      }
    }
    return { expired: count };
  }

  private static async claimDueTasks(clinicId: string, limit: number, now: Date) {
    const staleBefore = new Date(now.getTime() - 10 * 60 * 1000);
    await db
      .update(appointmentRecoveryTasksTable)
      .set({ status: "pending", updatedAt: now })
      .where(
        and(
          eq(appointmentRecoveryTasksTable.clinicId, clinicId),
          eq(appointmentRecoveryTasksTable.status, "processing"),
          lte(appointmentRecoveryTasksTable.updatedAt, staleBefore),
        ),
      );
    const candidates = await db
      .select()
      .from(appointmentRecoveryTasksTable)
      .where(
        and(
          eq(appointmentRecoveryTasksTable.clinicId, clinicId),
          eq(appointmentRecoveryTasksTable.status, "pending"),
          lte(appointmentRecoveryTasksTable.dueAt, now),
          inArray(appointmentRecoveryTasksTable.type, [
            "confirmation",
            "final_reminder",
            "slot_offer",
            "recall",
            "no_response_check",
          ]),
        ),
      )
      .orderBy(asc(appointmentRecoveryTasksTable.dueAt))
      .limit(limit);
    const claimed: any[] = [];
    for (const task of candidates) {
      const [row] = await db
        .update(appointmentRecoveryTasksTable)
        .set({ status: "processing", updatedAt: now })
        .where(
          and(
            eq(appointmentRecoveryTasksTable.id, task.id),
            eq(appointmentRecoveryTasksTable.status, "pending"),
          ),
        )
        .returning();
      if (row) claimed.push(row);
    }
    return claimed;
  }

  private static async templateContext(task: any, patient: any) {
    const [clinic] = await db
      .select()
      .from(clinicsTable)
      .where(eq(clinicsTable.id, task.clinicId))
      .limit(1);
    const [appointment] = task.appointmentId
      ? await db
          .select()
          .from(appointmentsTable)
          .where(
            and(
              eq(appointmentsTable.id, task.appointmentId),
              eq(appointmentsTable.clinicId, task.clinicId),
            ),
          )
          .limit(1)
      : [null];
    const [doctor] = appointment?.doctorId
      ? await db
          .select({ name: usersTable.name })
          .from(usersTable)
          .where(and(eq(usersTable.id, appointment.doctorId), eq(usersTable.clinicId, task.clinicId)))
          .limit(1)
      : [null];
    const [service] = appointment?.serviceId
      ? await db
          .select({ name: clinicServicesTable.name })
          .from(clinicServicesTable)
          .where(
            and(
              eq(clinicServicesTable.id, appointment.serviceId),
              eq(clinicServicesTable.clinicId, task.clinicId),
            ),
          )
          .limit(1)
      : [null];
    const [offer] = task.slotOfferId
      ? await db
          .select()
          .from(appointmentSlotOffersTable)
          .where(
            and(
              eq(appointmentSlotOffersTable.id, task.slotOfferId),
              eq(appointmentSlotOffersTable.clinicId, task.clinicId),
            ),
          )
          .limit(1)
      : [null];
    const timeZone = clinic?.timeZone ?? appointment?.timeZoneAtBook ?? "Africa/Cairo";
    const expiry = offer
      ? new Intl.DateTimeFormat(patient?.preferredLanguage === "en" ? "en-GB" : "ar-EG", {
          timeZone,
          hour: "2-digit",
          minute: "2-digit",
        }).format(offer.expiresAt)
      : "";
    return {
      appointment,
      parameters: {
        patient_name: patient?.name ?? "",
        clinic_name: clinic?.name ?? "Clinic Squad",
        doctor_name: doctor?.name ?? "",
        service_name: service?.name ?? appointment?.type ?? "",
        date: appointment?.date ?? "",
        time: appointment?.time ?? "",
        expiry_time: expiry,
      },
    };
  }

  static async processDueTasks(clinicId: string, limit = 50, now = new Date()) {
    await this.expireOffers(clinicId, now);
    const settings = await this.settingsRow(clinicId);
    if (!settings?.enabled) return { processed: 0, sent: 0, queued: 0, failed: 0, provider: "disabled" };
    if (!(await this.entitlement(clinicId)).entitled) {
      return { processed: 0, sent: 0, queued: 0, failed: 0, provider: "disabled", reason: "premium_required" };
    }
    const tasks = await this.claimDueTasks(clinicId, limit, now);
    const provider = getWhatsappProvider(settings.whatsappProvider);
    let sent = 0;
    let queued = 0;
    let failed = 0;

    for (const task of tasks) {
      if (task.type === "no_response_check") {
        const [appointment] = task.appointmentId
          ? await db
              .select()
              .from(appointmentsTable)
              .where(
                and(
                  eq(appointmentsTable.id, task.appointmentId),
                  eq(appointmentsTable.clinicId, clinicId),
                ),
              )
              .limit(1)
          : [null];
        if (
          appointment?.status === "scheduled" &&
          ["queued", "sent"].includes(appointment.confirmationStatus)
        ) {
          await db
            .update(appointmentsTable)
            .set({ confirmationStatus: "no_response" })
            .where(eq(appointmentsTable.id, appointment.id));
          await db.insert(appointmentRecoveryTasksTable).values({
            id: randomUUID(),
            clinicId,
            patientId: appointment.patientId,
            appointmentId: appointment.id,
            type: "exception",
            status: "pending",
            dueAt: now,
            payload: { reason: "confirmation_no_response" },
          });
        }
        await db
          .update(appointmentRecoveryTasksTable)
          .set({ status: "completed", completedAt: now, updatedAt: now })
          .where(eq(appointmentRecoveryTasksTable.id, task.id));
        continue;
      }

      const [patient] = task.patientId
        ? await db
            .select()
            .from(patientsTable)
            .where(and(eq(patientsTable.id, task.patientId), eq(patientsTable.clinicId, clinicId)))
            .limit(1)
        : [null];
      const phone = normalizeWhatsappPhone(patient?.phone);
      const templateName = String((task.payload as any)?.templateName ?? task.type);
      let result: any;
      const monthlyLimit = RECOVERY_MONTHLY_UTILITY_LIMIT;
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const [usage] = await db
        .select({ value: count() })
        .from(whatsappMessagesTable)
        .where(
          and(
            eq(whatsappMessagesTable.clinicId, clinicId),
            eq(whatsappMessagesTable.direction, "outbound"),
            inArray(whatsappMessagesTable.status, ["sent", "delivered", "read"]),
            gte(whatsappMessagesTable.createdAt, monthStart),
          ),
        );
      if (provider.name === "meta" && monthlyLimit > 0 && usage.value >= monthlyLimit) {
        result = {
          status: "failed",
          provider: provider.name,
          providerMessageId: null,
          error: "Monthly WhatsApp message limit reached",
          retryable: false,
        };
      } else if (!patient || patient.whatsappOptOutAt || !phone) {
        result = {
          status: "failed",
          provider: provider.name,
          providerMessageId: null,
          error: patient?.whatsappOptOutAt
            ? "Patient opted out of WhatsApp messages"
            : "Patient WhatsApp phone is missing or invalid",
          retryable: false,
        };
      } else {
        const context = await this.templateContext(task, patient);
        const buttons =
          task.type === "confirmation" && task.appointmentId
            ? [
                { action: "confirm", contextId: task.appointmentId },
                { action: "reschedule", contextId: task.appointmentId },
                { action: "cancel", contextId: task.appointmentId },
              ]
            : task.type === "slot_offer" && task.slotOfferId
              ? [
                  { action: "slot_accept", contextId: task.slotOfferId },
                  { action: "slot_decline", contextId: task.slotOfferId },
                ]
              : [];
        result = await provider.sendTemplate({
          clinicId,
          patientId: task.patientId,
          phone,
          senderId: settings.whatsappSenderId,
          templateName,
          language: patient.preferredLanguage ?? "ar",
          parameters: context.parameters,
          parameterOrder: [
            "patient_name",
            "clinic_name",
            "doctor_name",
            "service_name",
            "date",
            "time",
            ...(task.type === "slot_offer" ? ["expiry_time"] : []),
          ],
          buttons,
          context: {
            appointmentId: task.appointmentId,
            slotOfferId: task.slotOfferId,
            taskId: task.id,
          },
        });
      }

      await db.insert(whatsappMessagesTable).values({
        id: randomUUID(),
        clinicId,
        patientId: task.patientId,
        appointmentId: task.appointmentId,
        slotOfferId: task.slotOfferId,
        direction: "outbound",
        provider: result.provider,
        providerMessageId: result.providerMessageId,
        templateName,
        status: result.status,
        payload: { taskId: task.id, type: task.type },
        error: result.error,
        scheduledFor: task.dueAt,
        sentAt: result.status === "sent" ? now : null,
      });

      const attempts = task.attempts + 1;
      const retryDelay = result.status === "failed" && result.retryable
        ? recoveryRetryDelayMinutes(attempts)
        : null;
      await db
        .update(appointmentRecoveryTasksTable)
        .set({
          status: retryDelay ? "pending" : result.status === "failed" ? "failed" : "completed",
          dueAt: retryDelay ? new Date(now.getTime() + retryDelay * 60 * 1000) : task.dueAt,
          attempts,
          lastError: result.error,
          completedAt: retryDelay || result.status === "failed" ? null : now,
          updatedAt: now,
        })
        .where(eq(appointmentRecoveryTasksTable.id, task.id));

      if (result.status === "queued" || (result.status === "failed" && !retryDelay)) {
        await db.insert(appointmentRecoveryTasksTable).values({
          id: randomUUID(),
          clinicId,
          patientId: task.patientId,
          appointmentId: task.appointmentId,
          waitlistEntryId: task.waitlistEntryId,
          slotOfferId: task.slotOfferId,
          type: "exception",
          status: "pending",
          dueAt: now,
          payload: {
            reason:
              result.status === "queued"
                ? "whatsapp_provider_not_configured"
                : "whatsapp_send_failed",
            sourceTaskId: task.id,
            error: result.error,
          },
        });
      }
      if (task.appointmentId && task.type === "confirmation") {
        await db
          .update(appointmentsTable)
          .set({
            confirmationStatus:
              result.status === "sent"
                ? "sent"
                : patient?.whatsappOptOutAt
                  ? "opted_out"
                  : "queued",
            confirmationSentAt: result.status === "sent" ? now : null,
          })
          .where(eq(appointmentsTable.id, task.appointmentId));
      }
      if (result.status === "sent") sent += 1;
      else if (result.status === "queued") queued += 1;
      else failed += 1;
    }
    return { processed: tasks.length, sent, queued, failed, provider: provider.name };
  }

  static async processAllDueTasks(limitPerClinic = 50, now = new Date()) {
    const enabled = await db
      .select({ clinicId: appointmentRecoverySettingsTable.clinicId })
      .from(appointmentRecoverySettingsTable)
      .where(eq(appointmentRecoverySettingsTable.enabled, true));
    const results = [];
    for (const row of enabled) {
      results.push({ clinicId: row.clinicId, ...(await this.processDueTasks(row.clinicId, limitPerClinic, now)) });
    }
    return { clinics: results.length, results };
  }

  static async processMetaWebhookEvent(event: any) {
    if (!event.phoneNumberId) return { ignored: true, reason: "missing_phone_number_id" };
    const [settings] = await db
      .select()
      .from(appointmentRecoverySettingsTable)
      .where(eq(appointmentRecoverySettingsTable.whatsappSenderId, event.phoneNumberId))
      .limit(1);
    if (!settings) return { ignored: true, reason: "unknown_sender" };

    if (event.kind === "status") {
      const status = ["sent", "delivered", "read", "failed"].includes(event.status)
        ? event.status
        : null;
      if (!status) return { ignored: true, reason: "unknown_status" };
      const patch: Record<string, any> = { status, updatedAt: new Date() };
      if (status === "delivered" || status === "read") patch.deliveredAt = new Date();
      if (status === "read") patch.readAt = new Date();
      await db
        .update(whatsappMessagesTable)
        .set(patch)
        .where(
          and(
            eq(whatsappMessagesTable.clinicId, settings.clinicId),
            eq(whatsappMessagesTable.provider, "meta"),
            eq(whatsappMessagesTable.providerMessageId, event.providerMessageId),
          ),
        );
      return { duplicate: false, status };
    }

    const fromPhone = normalizeWhatsappPhone(event.fromPhone);
    const patients = await db
      .select()
      .from(patientsTable)
      .where(eq(patientsTable.clinicId, settings.clinicId));
    const patient = patients.find(
      (row: any) => normalizeWhatsappPhone(row.phone) === fromPhone,
    );
    const decoded = decodeRecoveryButtonPayload(event.actionPayload);
    const isSlotAction = decoded?.action === "slot_accept" || decoded?.action === "slot_decline";
    return this.processWebhook({
      clinicId: settings.clinicId,
      provider: "meta",
      providerMessageId: event.providerMessageId,
      patientId: patient?.id ?? null,
      appointmentId: decoded && !isSlotAction ? decoded.contextId : null,
      slotOfferId: decoded && isSlotAction ? decoded.contextId : null,
      action: decoded?.action ?? event.actionPayload ?? null,
      text: event.text,
      payload: { fromPhone, type: event.raw?.type ?? null },
    });
  }

  static async processWebhook(input: {
    clinicId: string;
    provider?: string;
    providerMessageId: string;
    patientId?: string | null;
    appointmentId?: string | null;
    slotOfferId?: string | null;
    action?: string | null;
    text?: string | null;
    payload?: Record<string, unknown>;
  }) {
    const provider = input.provider ?? "disabled";
    const [existing] = await db
      .select()
      .from(whatsappMessagesTable)
      .where(
        and(
          eq(whatsappMessagesTable.provider, provider),
          eq(whatsappMessagesTable.providerMessageId, input.providerMessageId),
        ),
      )
      .limit(1);
    if (existing) return { duplicate: true, messageId: existing.id };

    const action = normalizeRecoveryAction(input.action ?? input.text);
    const messageId = randomUUID();
    await db.insert(whatsappMessagesTable).values({
      id: messageId,
      clinicId: input.clinicId,
      patientId: input.patientId ?? null,
      appointmentId: input.appointmentId ?? null,
      slotOfferId: input.slotOfferId ?? null,
      direction: "inbound",
      provider,
      providerMessageId: input.providerMessageId,
      status: "received",
      action,
      payload: input.payload ?? {},
    });

    if (action === "opt_out" && input.patientId) {
      await db
        .update(patientsTable)
        .set({ whatsappOptOutAt: new Date(), updatedAt: new Date() })
        .where(and(eq(patientsTable.id, input.patientId), eq(patientsTable.clinicId, input.clinicId)));
      if (input.appointmentId) {
        await db
          .update(appointmentsTable)
          .set({ confirmationStatus: "opted_out", confirmationRespondedAt: new Date() })
          .where(
            and(
              eq(appointmentsTable.id, input.appointmentId),
              eq(appointmentsTable.clinicId, input.clinicId),
            ),
          );
      }
      return { duplicate: false, action };
    }

    if (!(await this.entitlement(input.clinicId)).entitled) {
      return { duplicate: false, action, ignored: true, reason: "premium_required" };
    }

    if (input.slotOfferId && (action === "slot_accept" || action === "slot_decline")) {
      const [offer] = await db
        .select({ patientId: appointmentSlotOffersTable.patientId })
        .from(appointmentSlotOffersTable)
        .where(
          and(
            eq(appointmentSlotOffersTable.id, input.slotOfferId),
            eq(appointmentSlotOffersTable.clinicId, input.clinicId),
          ),
        )
        .limit(1);
      if (!offer) throw new Error("Slot offer not found");
      if (input.patientId && offer.patientId !== input.patientId) {
        throw new Error("Slot offer patient mismatch");
      }
      return {
        duplicate: false,
        action,
        ...(action === "slot_accept"
          ? await this.acceptSlotOffer(input.clinicId, input.slotOfferId)
          : await this.declineSlotOffer(input.clinicId, input.slotOfferId)),
      };
    }

    if (input.appointmentId && ["confirm", "cancel", "reschedule"].includes(action)) {
      const [appointment] = await db
        .select()
        .from(appointmentsTable)
        .where(
          and(
            eq(appointmentsTable.id, input.appointmentId),
            eq(appointmentsTable.clinicId, input.clinicId),
          ),
        )
        .limit(1);
      if (!appointment) throw new Error("Appointment not found");
      if (input.patientId && appointment.patientId !== input.patientId) {
        throw new Error("Appointment patient mismatch");
      }
      if (action === "confirm") {
        await db
          .update(appointmentsTable)
          .set({ confirmationStatus: "confirmed", confirmationRespondedAt: new Date() })
          .where(eq(appointmentsTable.id, appointment.id));
      } else if (action === "cancel") {
        const [cancelled] = await db
          .update(appointmentsTable)
          .set({
            status: "cancelled",
            confirmationStatus: "cancelled_by_patient",
            confirmationRespondedAt: new Date(),
            cancelledAt: new Date(),
            cancellationReason: "patient_whatsapp",
          })
          .where(eq(appointmentsTable.id, appointment.id))
          .returning();
        await this.handleAppointmentCancelled(cancelled);
      } else {
        await db
          .update(appointmentsTable)
          .set({ confirmationStatus: "reschedule_requested", confirmationRespondedAt: new Date() })
          .where(eq(appointmentsTable.id, appointment.id));
        await db.insert(appointmentRecoveryTasksTable).values({
          id: randomUUID(),
          clinicId: input.clinicId,
          patientId: appointment.patientId,
          appointmentId: appointment.id,
          type: "exception",
          status: "pending",
          dueAt: new Date(),
          payload: { reason: "reschedule_requested" },
        });
      }
      return { duplicate: false, action };
    }

    await db.insert(appointmentRecoveryTasksTable).values({
      id: randomUUID(),
      clinicId: input.clinicId,
      patientId: input.patientId ?? null,
      appointmentId: input.appointmentId ?? null,
      slotOfferId: input.slotOfferId ?? null,
      type: "exception",
      status: "pending",
      dueAt: new Date(),
      payload: { reason: "unknown_whatsapp_reply", text: input.text ?? null },
    });
    return { duplicate: false, action };
  }

  static async acceptSlotOffer(clinicId: string, offerId: string) {
    return db.transaction(async (tx: any) => {
      const [offer] = await tx
        .select()
        .from(appointmentSlotOffersTable)
        .where(
          and(
            eq(appointmentSlotOffersTable.id, offerId),
            eq(appointmentSlotOffersTable.clinicId, clinicId),
          ),
        )
        .limit(1)
        .for("update");
      if (!offer) throw new Error("Slot offer not found");
      if (offer.status !== "offered") return { accepted: false, reason: offer.status };
      if (offer.expiresAt < new Date()) {
        await tx
          .update(appointmentSlotOffersTable)
          .set({ status: "expired", respondedAt: new Date(), updatedAt: new Date() })
          .where(eq(appointmentSlotOffersTable.id, offer.id));
        await tx
          .update(cancellationWaitlistEntriesTable)
          .set({ status: "waiting", updatedAt: new Date() })
          .where(eq(cancellationWaitlistEntriesTable.id, offer.waitlistEntryId));
        return { accepted: false, reason: "expired" };
      }

      const [cancelled] = await tx
        .select()
        .from(appointmentsTable)
        .where(
          and(
            eq(appointmentsTable.id, offer.cancelledAppointmentId),
            eq(appointmentsTable.clinicId, clinicId),
          ),
        )
        .limit(1)
        .for("update");
      if (!cancelled || cancelled.status !== "cancelled") {
        return { accepted: false, reason: "slot_no_longer_available" };
      }

      const [alreadyFilled] = await tx
        .select({ id: appointmentsTable.id })
        .from(appointmentsTable)
        .where(
          and(
            eq(appointmentsTable.clinicId, clinicId),
            eq(appointmentsTable.recoveredFromAppointmentId, cancelled.id),
            inArray(appointmentsTable.status, ["scheduled", "checked_in", "completed"]),
          ),
        )
        .limit(1);
      if (alreadyFilled) return { accepted: false, reason: "already_filled" };

      const [patient] = await tx
        .select()
        .from(patientsTable)
        .where(and(eq(patientsTable.id, offer.patientId), eq(patientsTable.clinicId, clinicId)))
        .limit(1);
      if (!patient) throw new Error("Patient not found");
      const [entry] = await tx
        .select()
        .from(cancellationWaitlistEntriesTable)
        .where(eq(cancellationWaitlistEntriesTable.id, offer.waitlistEntryId))
        .limit(1);

      const appointmentId = randomUUID();
      await tx.insert(appointmentsTable).values({
        id: appointmentId,
        clinicId,
        patientId: patient.id,
        patientName: patient.name,
        date: cancelled.date,
        time: cancelled.time,
        status: "scheduled",
        type: cancelled.type,
        notes: entry?.notes ?? null,
        fee: cancelled.fee,
        priceId: cancelled.priceId,
        timeZoneAtBook: cancelled.timeZoneAtBook,
        doctorId: entry?.doctorId ?? cancelled.doctorId,
        serviceId: entry?.serviceId ?? cancelled.serviceId,
        durationMinutes: entry?.durationMinutes ?? cancelled.durationMinutes,
        confirmationStatus: "confirmed",
        confirmationRespondedAt: new Date(),
        bookingSource: "cancellation_waitlist",
        recoveredFromAppointmentId: cancelled.id,
      });
      await tx
        .update(appointmentSlotOffersTable)
        .set({
          status: "accepted",
          respondedAt: new Date(),
          createdAppointmentId: appointmentId,
          updatedAt: new Date(),
        })
        .where(eq(appointmentSlotOffersTable.id, offer.id));
      await tx
        .update(cancellationWaitlistEntriesTable)
        .set({ status: "booked", updatedAt: new Date() })
        .where(eq(cancellationWaitlistEntriesTable.id, offer.waitlistEntryId));
      return { accepted: true, appointmentId };
    });
  }

  static async declineSlotOffer(clinicId: string, offerId: string) {
    const [offer] = await db
      .select()
      .from(appointmentSlotOffersTable)
      .where(
        and(
          eq(appointmentSlotOffersTable.id, offerId),
          eq(appointmentSlotOffersTable.clinicId, clinicId),
        ),
      )
      .limit(1);
    if (!offer) throw new Error("Slot offer not found");
    if (offer.status !== "offered") return { declined: false, reason: offer.status };
    await db.transaction(async (tx: any) => {
      await tx
        .update(appointmentSlotOffersTable)
        .set({ status: "declined", respondedAt: new Date(), updatedAt: new Date() })
        .where(eq(appointmentSlotOffersTable.id, offer.id));
      await tx
        .update(cancellationWaitlistEntriesTable)
        .set({ status: "waiting", updatedAt: new Date() })
        .where(eq(cancellationWaitlistEntriesTable.id, offer.waitlistEntryId));
    });
    const [cancelled] = await db
      .select()
      .from(appointmentsTable)
      .where(
        and(
          eq(appointmentsTable.id, offer.cancelledAppointmentId),
          eq(appointmentsTable.clinicId, clinicId),
        ),
      )
      .limit(1);
    const next = cancelled
      ? await this.handleAppointmentCancelled(cancelled, offer.waitlistEntryId)
      : { offered: false, reason: "cancelled_appointment_not_found" };
    return { declined: true, next };
  }

  static async countPendingTasks(clinicId: string) {
    const [row] = await db
      .select({ value: count() })
      .from(appointmentRecoveryTasksTable)
      .where(
        and(
          eq(appointmentRecoveryTasksTable.clinicId, clinicId),
          eq(appointmentRecoveryTasksTable.status, "pending"),
        ),
      );
    return row.value;
  }
}
