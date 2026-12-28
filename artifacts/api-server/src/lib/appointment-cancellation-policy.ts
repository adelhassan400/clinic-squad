// Pure appointment-cancellation rules. No database imports, so the status
// transition can be unit tested without PostgreSQL.

export type AppointmentCancellationDecision =
  | { allowed: true; alreadyCancelled: boolean }
  | { allowed: false; code: "appointment_not_cancellable" };

/**
 * A scheduled appointment can be cancelled. Repeating the same cancellation
 * is allowed as an idempotent no-op so a client can safely retry and the
 * recovery trigger can be re-run if its first attempt failed after the
 * appointment row was committed. Appointments that have already started or
 * finished cannot be rewritten as cancellations.
 */
export function appointmentCancellationDecision(
  currentStatus: string,
): AppointmentCancellationDecision {
  if (currentStatus === "scheduled") {
    return { allowed: true, alreadyCancelled: false };
  }
  if (currentStatus === "cancelled") {
    return { allowed: true, alreadyCancelled: true };
  }
  return { allowed: false, code: "appointment_not_cancellable" };
}

export function canCancelAppointment(currentStatus: string): boolean {
  return appointmentCancellationDecision(currentStatus).allowed;
}
