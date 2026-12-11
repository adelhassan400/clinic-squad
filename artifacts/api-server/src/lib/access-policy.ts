// Access rules shared by the API middleware and routes. No imports on purpose,
// so they can be unit tested without a database.

// Clinics in these states are awaiting activation by the platform admin.
const PRE_ACTIVATION_STATUSES = ["pending", "pending_approval"];

export function isPreActivationClinicStatus(status: string | null | undefined): boolean {
  return !!status && PRE_ACTIVATION_STATUSES.includes(status);
}

// Roles that may read or write clinic finance data (reports, daily totals,
// manual income/expense records). Doctors are not included as a role:
// the clinic's founding owner (clinics.owner_id) is allowed separately, and
// doctors added to the team keep clinical access only.
export const FINANCE_ROLES = ["admin", "manager", "superadmin"];

// Roles that may record money changing hands: collecting cash at check-in and
// marking a patient or cash transaction paid (the reception desk).
export const PAYMENT_COLLECTION_ROLES = ["admin", "manager", "secretary", "superadmin"];

export function canCollectPayment(role: string | null | undefined): boolean {
  return !!role && PAYMENT_COLLECTION_ROLES.includes(role);
}

// Roles that must not see medical details of a patient. "manager" is a non-physician clinic
// owner: booking and demographic data only, no diagnosis, notes, allergies or prescriptions.
export const MEDICAL_REDACTED_ROLES = ["assistant", "secretary", "nurse", "manager"];

export function isMedicalRedactedRole(role: string | null | undefined): boolean {
  return !!role && MEDICAL_REDACTED_ROLES.includes(role);
}

export function redactPatientForRole<T extends object>(patient: T, role: string | null | undefined): T {
  if (!isMedicalRedactedRole(role)) return patient;
  const out: Record<string, unknown> = { ...patient, diagnosis: null, clinicalNotes: null, chronicConditions: null };
  if (role === "manager") {
    out.allergies = null;
    out.bloodType = null;
    out.notes = null;
  }
  return out as T;
}

export function canAccessFinance(role: string | null | undefined): boolean {
  return !!role && FINANCE_ROLES.includes(role);
}

/**
 * Cash transaction status changes per role. The founding owner is owner-level;
 * callers pass an effective role that already accounts for that.
 *   - marking "paid" is collection (desk roles),
 *   - marking "free" waives money (owner-level),
 *   - reverting to "unpaid" voids a recorded payment or waiver (owner-level).
 */
export function canChangeCashStatus(
  role: string | null | undefined,
  _from: string,
  to: string,
): boolean {
  if (to === "paid") return canCollectPayment(role);
  if (to === "free" || to === "unpaid") return canAccessFinance(role);
  return false;
}

/**
 * v7.1 capability names for the two money actions that are owner-level by
 * identity rather than by role: waiving a payment (create or revoke a waiver)
 * and voiding a recorded payment. No role grants either one, an admin who is
 * not the owner cannot use them, and an owner whose role is "doctor" can. The
 * only inputs are the founder check the caller already made against
 * `clinics.owner_id` and whether the request is a support session. Adel's
 * Dec 11 decision: a support session cannot use them, not even an escalated
 * one, so these two actions stay with the owner acting directly. Naming them
 * here cannot widen who may act.
 */
export const FINANCE_WAIVE = "finance.waive";
export const FINANCE_VOID = "finance.void";

export function canWaivePayment(isFounder: boolean, isSupportSession = false): boolean {
  return isFounder === true && isSupportSession !== true;
}

export function canVoidPayment(isFounder: boolean, isSupportSession = false): boolean {
  return isFounder === true && isSupportSession !== true;
}

// The dashboard summary carries monthly revenue and expenses. Other roles get
// zeros so the response shape stays the same but no finance figures leak.
export function dashboardForRole<T extends { monthlyRevenue: number; monthlyExpenses: number }>(
  summary: T,
  role: string | null | undefined,
): T {
  if (canAccessFinance(role)) return summary;
  return { ...summary, monthlyRevenue: 0, monthlyExpenses: 0 };
}
