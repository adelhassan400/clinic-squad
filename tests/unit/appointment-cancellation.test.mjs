import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  appointmentCancellationDecision,
  canCancelAppointment,
} from "../../artifacts/api-server/src/lib/appointment-cancellation-policy.ts";

const appointmentsPage = readFileSync(
  new URL(
    "../../artifacts/clinic-squad/src/pages/appointments.tsx",
    import.meta.url,
  ),
  "utf8",
);
const appointmentService = readFileSync(
  new URL(
    "../../artifacts/api-server/src/services/appointment.service.ts",
    import.meta.url,
  ),
  "utf8",
);
const recoveryService = readFileSync(
  new URL(
    "../../artifacts/api-server/src/services/appointment-recovery.service.ts",
    import.meta.url,
  ),
  "utf8",
);

test("only scheduled appointments can newly be cancelled", () => {
  assert.deepEqual(appointmentCancellationDecision("scheduled"), {
    allowed: true,
    alreadyCancelled: false,
  });
  for (const status of ["checked_in", "completed", "no_show", "waiting"]) {
    assert.deepEqual(appointmentCancellationDecision(status), {
      allowed: false,
      code: "appointment_not_cancellable",
    });
    assert.equal(canCancelAppointment(status), false);
  }
});

test("repeating a cancellation is idempotent and can retry recovery", () => {
  assert.deepEqual(appointmentCancellationDecision("cancelled"), {
    allowed: true,
    alreadyCancelled: true,
  });
  assert.match(
    appointmentService,
    /if \(result\.appointment\.status === "cancelled"\) \{[\s\S]*handleAppointmentCancelled\(result\.appointment\)/,
  );
  assert.doesNotMatch(
    appointmentService,
    /status === "cancelled" && result\.before\.status !== "cancelled"/,
  );
});

test("cancellation keeps the record and records when and why", () => {
  assert.match(appointmentService, /dbUpdates\.status = updates\.status/);
  assert.match(appointmentService, /dbUpdates\.cancelledAt = new Date\(\)/);
  assert.match(
    appointmentService,
    /dbUpdates\.cancellationReason = updates\.cancellationReason \?\? "clinic_cancelled"/,
  );
});

test("recovery trigger creates an offer or a deduplicated follow-up task", () => {
  assert.match(recoveryService, /rankWaitlistCandidates\(entries, appointment, today\)/);
  assert.match(recoveryService, /status: "offered"/);
  assert.match(recoveryService, /type: "slot_offer"/);
  assert.match(recoveryService, /recordCancellationException/);
  assert.match(recoveryService, /cancelled_slot_no_waitlist_match/);
  assert.match(recoveryService, /task\.payload\?\.reason === reason/);
  assert.match(
    recoveryService,
    /cancelTasksForAppointment\(appointment\.clinicId, appointment\.id, \[[\s\S]*"confirmation"[\s\S]*"final_reminder"[\s\S]*"no_response_check"/,
  );
});

test("appointment cancel and delete confirmations are in-app dialogs", () => {
  assert.doesNotMatch(appointmentsPage, /window\.confirm/);
  assert.doesNotMatch(appointmentsPage, /window\.prompt/);
  assert.doesNotMatch(appointmentsPage, /window\.alert/);
  assert.doesNotMatch(appointmentsPage, /(^|[^.\w])confirm\(/);
  assert.match(appointmentsPage, /data-testid="dialog-cancel-appointment"/);
  assert.match(appointmentsPage, /data-testid="button-confirm-cancel-appointment"/);
  assert.match(appointmentsPage, /data-testid="cancel-appointment-error"/);
  assert.match(appointmentsPage, /status: "cancelled"/);
  assert.match(appointmentsPage, /cancellationReason: "clinic_cancelled"/);
  assert.match(appointmentsPage, /data-testid="dialog-delete-appointment"/);
});
