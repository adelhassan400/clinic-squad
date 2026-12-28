import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRecoverySettingsValues,
  canManageRecoverySettings,
  canOperateRecovery,
  hasAppointmentRecoveryEntitlement,
  RECOVERY_MONTHLY_UTILITY_LIMIT,
  RECOVERY_OVERAGE_PRICE_EGP,
  normalizeRecoveryAction,
  rankWaitlistCandidates,
} from "../../artifacts/api-server/src/lib/appointment-recovery-policy.ts";

test("recovery settings are owner/admin/manager only", () => {
  for (const role of ["admin", "manager", "superadmin"]) {
    assert.equal(canManageRecoverySettings(role), true);
  }
  for (const role of ["doctor", "secretary", "nurse", "assistant", null]) {
    assert.equal(canManageRecoverySettings(role), false);
  }
  assert.equal(canManageRecoverySettings("doctor", true), true);
});

test("secretary can operate recovery; nurse and assistant cannot", () => {
  assert.equal(canOperateRecovery("secretary"), true);
  assert.equal(canOperateRecovery("manager"), true);
  assert.equal(canOperateRecovery("nurse"), false);
  assert.equal(canOperateRecovery("assistant"), false);
  assert.equal(canOperateRecovery("doctor"), false);
});

test("appointment recovery is Premium-only, with active trial access", () => {
  const now = new Date("2026-12-20T12:00:00.000Z");
  assert.equal(hasAppointmentRecoveryEntitlement("premium", null, now), true);
  assert.equal(hasAppointmentRecoveryEntitlement("basic", null, now), false);
  assert.equal(hasAppointmentRecoveryEntitlement("expired", null, now), false);
  assert.equal(hasAppointmentRecoveryEntitlement("trial", "2026-12-27T12:00:00.000Z", now), true);
  assert.equal(hasAppointmentRecoveryEntitlement("trial", "2026-12-19T12:00:00.000Z", now), false);
  assert.equal(hasAppointmentRecoveryEntitlement("trial", null, now), true);
  assert.equal(RECOVERY_MONTHLY_UTILITY_LIMIT, 1500);
  assert.equal(RECOVERY_OVERAGE_PRICE_EGP, 0.75);
});

test("first recovery settings save strips display-only fields before insert", () => {
  const now = new Date("2026-12-28T12:00:00.000Z");
  const values = buildRecoverySettingsValues(
    "clinic-1",
    {
      clinicId: "clinic-1",
      enabled: true,
      confirmationLeadHours: 24,
      finalReminderLeadHours: 3,
      offerHoldMinutes: 30,
      quietHoursStart: "22:00",
      quietHoursEnd: "08:00",
      whatsappProvider: "disabled",
      whatsappSenderId: null,
      createdAt: null,
      updatedAt: null,
      entitled: true,
      subscriptionStatus: "trial",
      monthlyUtilityLimit: 1500,
      overagePriceEgp: 0.75,
    },
    false,
    now,
  );

  assert.deepEqual(values, {
    clinicId: "clinic-1",
    enabled: true,
    confirmationLeadHours: 24,
    finalReminderLeadHours: 3,
    offerHoldMinutes: 30,
    quietHoursStart: "22:00",
    quietHoursEnd: "08:00",
    whatsappProvider: "disabled",
    whatsappSenderId: null,
    updatedAt: now,
  });
  assert.equal("createdAt" in values, false);
  assert.equal("entitled" in values, false);
});

test("webhook actions normalize English and Arabic button values", () => {
  assert.equal(normalizeRecoveryAction("confirm"), "confirm");
  assert.equal(normalizeRecoveryAction("تأكيد"), "confirm");
  assert.equal(normalizeRecoveryAction("slot-accept"), "slot_accept");
  assert.equal(normalizeRecoveryAction("إيقاف"), "opt_out");
  assert.equal(normalizeRecoveryAction("hello"), "unknown");
});

test("waitlist ranking respects doctor, service, duration, date, time and priority", () => {
  const slot = {
    doctorId: "doc-1",
    serviceId: "service-1",
    durationMinutes: 45,
    date: "2026-12-21",
    time: "11:00",
  };
  const base = {
    doctorId: "doc-1",
    serviceId: "service-1",
    durationMinutes: 30,
    earliestDate: null,
    latestDate: null,
    preferredTimeFrom: null,
    preferredTimeTo: null,
    acceptsSameDay: true,
    priority: 0,
    status: "waiting",
    createdAt: "2026-12-20T08:00:00.000Z",
  };
  const ranked = rankWaitlistCandidates(
    [
      { ...base, id: "wrong-doctor", doctorId: "doc-2", priority: 99 },
      { ...base, id: "too-long", durationMinutes: 60, priority: 90 },
      { ...base, id: "later", priority: 1, createdAt: "2026-12-20T09:00:00.000Z" },
      { ...base, id: "first", priority: 5 },
      { ...base, id: "wrong-time", preferredTimeFrom: "12:00", priority: 80 },
    ],
    slot,
    "2026-12-20",
  );
  assert.deepEqual(ranked.map((entry) => entry.id), ["first", "later"]);
});

import {
  adjustForQuietHours,
  appointmentDateTime,
  decodeRecoveryButtonPayload,
  encodeRecoveryButtonPayload,
  normalizeWhatsappPhone,
  recoveryRetryDelayMinutes,
} from "../../artifacts/api-server/src/lib/appointment-recovery-policy.ts";
import {
  MetaWhatsappProvider,
  buildMetaTemplatePayload,
  parseMetaWhatsappWebhook,
} from "../../artifacts/api-server/src/services/whatsapp-provider.ts";

test("clinic local appointment time converts through Africa/Cairo", () => {
  assert.equal(
    appointmentDateTime("2026-12-21", "10:00", "Africa/Cairo").toISOString(),
    "2026-12-21T08:00:00.000Z",
  );
});

test("quiet hours defer a night message to clinic morning", () => {
  const due = appointmentDateTime("2026-12-21", "23:30", "Africa/Cairo");
  assert.equal(
    adjustForQuietHours(due, "Africa/Cairo", "22:00", "08:00").toISOString(),
    "2026-12-22T06:00:00.000Z",
  );
});

test("Egyptian WhatsApp numbers normalize and invalid numbers fail", () => {
  assert.equal(normalizeWhatsappPhone("0100 123 4567"), "201001234567");
  assert.equal(normalizeWhatsappPhone("+20 100 123 4567"), "201001234567");
  assert.equal(normalizeWhatsappPhone("123"), null);
});

test("retry delays stop after three attempts", () => {
  assert.deepEqual([1, 2, 3, 4].map(recoveryRetryDelayMinutes), [5, 15, 45, null]);
});

test("Meta template payload carries ordered parameters and recovery buttons", () => {
  const payload = buildMetaTemplatePayload({
    clinicId: "clinic-1",
    patientId: "patient-1",
    phone: "201001234567",
    senderId: "phone-number-id",
    templateName: "appointment_confirmation_ar",
    language: "ar",
    parameters: { patient_name: "Mona", clinic_name: "Clinic" },
    parameterOrder: ["patient_name", "clinic_name"],
    buttons: [{ action: "confirm", contextId: "appointment-1" }],
    context: { appointmentId: "appointment-1" },
  });
  assert.equal(payload.template.language.code, "ar_EG");
  assert.equal(payload.template.components[0].parameters[0].text, "Mona");
  assert.equal(
    payload.template.components[1].parameters[0].payload,
    encodeRecoveryButtonPayload("confirm", "appointment-1"),
  );
  assert.deepEqual(decodeRecoveryButtonPayload("recovery:slot_accept:offer-1"), {
    action: "slot_accept",
    contextId: "offer-1",
  });
});

test("Meta provider sends through injected fetch without a real token", async () => {
  let request;
  const provider = new MetaWhatsappProvider({
    accessToken: "test-token",
    graphApiVersion: "v22.0",
    fetchFn: async (url, init) => {
      request = { url, init };
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ id: "wamid.test" }] }),
      };
    },
  });
  const result = await provider.sendTemplate({
    clinicId: "clinic-1",
    patientId: "patient-1",
    phone: "201001234567",
    senderId: "123456",
    templateName: "appointment_confirmation_ar",
    language: "ar",
    parameters: {},
    context: {},
  });
  assert.equal(result.status, "sent");
  assert.equal(result.providerMessageId, "wamid.test");
  assert.match(request.url, /graph\.facebook\.com\/v22\.0\/123456\/messages$/);
  assert.equal(request.init.headers.Authorization, "Bearer test-token");
});

test("Meta webhook parser extracts button replies and delivery statuses", () => {
  const events = parseMetaWhatsappWebhook({
    entry: [{
      changes: [{
        value: {
          metadata: { phone_number_id: "123456" },
          messages: [{
            id: "wamid.in",
            from: "201001234567",
            type: "button",
            button: { payload: "recovery:confirm:appointment-1", text: "تأكيد" },
          }],
          statuses: [{ id: "wamid.out", recipient_id: "201001234567", status: "delivered" }],
        },
      }],
    }],
  });
  assert.equal(events.length, 2);
  assert.equal(events[0].actionPayload, "recovery:confirm:appointment-1");
  assert.equal(events[1].kind, "status");
  assert.equal(events[1].status, "delivered");
});
