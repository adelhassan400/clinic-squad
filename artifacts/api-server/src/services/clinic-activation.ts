import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";
import { db, clinicsTable, auditLogsTable, type Clinic } from "@workspace/db";

/** Length of the free trial, in days, counted from activation. */
export const TRIAL_LENGTH_DAYS = 15;

export interface ActivationAdmin {
  id: string;
  email: string;
}

/**
 * Start a clinic's trial: flip it to active and, only when it has no trial end
 * date yet, set that date to activation + 15 days.
 *
 * Every activation path (the Activate button and the bulk Activate action) goes
 * through here, so a clinic activated in bulk behaves exactly like one
 * activated on its own: same status change, same trial clock, same audit entry.
 *
 * An existing trial_end_date is never moved: re-activating a clinic that was
 * deactivated must not silently extend its trial.
 *
 * Returns the updated clinic, or null when the clinic does not exist.
 */
export async function activateClinicForTrial(clinicId: string, admin: ActivationAdmin): Promise<Clinic | null> {
  const clinic = (await db.select().from(clinicsTable).where(eq(clinicsTable.id, clinicId)).limit(1))[0];
  if (!clinic) return null;

  const trialEndDate = clinic.trialEndDate ?? new Date(Date.now() + TRIAL_LENGTH_DAYS * 24 * 60 * 60 * 1000);

  const updated = (await db
    .update(clinicsTable)
    .set({ status: "active", trialEndDate })
    .where(eq(clinicsTable.id, clinicId))
    .returning())[0];
  if (!updated) return null;

  await db.insert(auditLogsTable).values({
    id: randomUUID(),
    adminId: admin.id,
    adminEmail: admin.email,
    action: "ACTIVATE_CLINIC_TRIAL",
    details: `Activated clinic ${clinic.name} (${clinic.id}) for trial access`,
  });

  return updated;
}
