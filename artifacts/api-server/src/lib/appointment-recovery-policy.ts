// Pure appointment-recovery rules. No database imports, so the role and
// matching decisions can be unit tested without PostgreSQL.

export const RECOVERY_MONTHLY_UTILITY_LIMIT = 1500;
export const RECOVERY_OVERAGE_PRICE_EGP = 0.75;

export function hasAppointmentRecoveryEntitlement(
  subscriptionStatus: string | null | undefined,
  trialEndDate?: Date | string | null,
  now = new Date(),
): boolean {
  if (subscriptionStatus === "premium") return true;
  if (subscriptionStatus !== "trial") return false;
  // The existing trial grants Premium entitlements. A null end date is a
  // legacy/active trial whose clock was not recorded; requireClinicAccess
  // still blocks clinics awaiting activation.
  if (!trialEndDate) return true;
  const end = trialEndDate instanceof Date ? trialEndDate : new Date(trialEndDate);
  return Number.isFinite(end.getTime()) && end > now;
}

export const RECOVERY_SETTINGS_ROLES = ["admin", "manager", "superadmin"];
export const RECOVERY_OPERATOR_ROLES = ["admin", "manager", "secretary", "superadmin"];

export const RECOVERY_DEFAULT_SETTINGS = {
  enabled: false,
  confirmationLeadHours: 24,
  finalReminderLeadHours: 3,
  offerHoldMinutes: 30,
  quietHoursStart: "22:00",
  quietHoursEnd: "08:00",
  whatsappProvider: "disabled",
  whatsappSenderId: null as string | null,
};

export type RecoverySettingsInput = Partial<typeof RECOVERY_DEFAULT_SETTINGS> &
  Record<string, unknown>;

/**
 * Build the exact column values for an appointment-recovery settings upsert.
 *
 * The settings route merges the current settings object with the request
 * patch. For a clinic that has never saved settings, that object contains
 * display-only fields such as entitled and createdAt: null. Passing those
 * through to the insert makes the first save fail on the NOT NULL created_at
 * column, so only persisted settings columns may cross this boundary.
 */
export function buildRecoverySettingsValues(
  clinicId: string,
  input: RecoverySettingsInput,
  whatsappProviderEnabled: boolean,
  now = new Date(),
) {
  return {
    clinicId,
    enabled: input.enabled ?? RECOVERY_DEFAULT_SETTINGS.enabled,
    confirmationLeadHours:
      input.confirmationLeadHours ?? RECOVERY_DEFAULT_SETTINGS.confirmationLeadHours,
    finalReminderLeadHours:
      input.finalReminderLeadHours ?? RECOVERY_DEFAULT_SETTINGS.finalReminderLeadHours,
    offerHoldMinutes: input.offerHoldMinutes ?? RECOVERY_DEFAULT_SETTINGS.offerHoldMinutes,
    quietHoursStart: input.quietHoursStart ?? RECOVERY_DEFAULT_SETTINGS.quietHoursStart,
    quietHoursEnd: input.quietHoursEnd ?? RECOVERY_DEFAULT_SETTINGS.quietHoursEnd,
    whatsappProvider:
      input.whatsappProvider === "meta" && whatsappProviderEnabled ? "meta" : "disabled",
    whatsappSenderId: input.whatsappSenderId ?? null,
    updatedAt: now,
  };
}

export function canManageRecoverySettings(
  role: string | null | undefined,
  isFounder = false,
): boolean {
  return isFounder || (!!role && RECOVERY_SETTINGS_ROLES.includes(role));
}

export function canOperateRecovery(
  role: string | null | undefined,
  isFounder = false,
): boolean {
  return isFounder || (!!role && RECOVERY_OPERATOR_ROLES.includes(role));
}

export type RecoveryWebhookAction =
  | "confirm"
  | "cancel"
  | "reschedule"
  | "slot_accept"
  | "slot_decline"
  | "opt_out"
  | "unknown";

export function normalizeRecoveryAction(value: unknown): RecoveryWebhookAction {
  const action = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (["confirm", "confirmed", "yes", "تأكيد", "أكد", "اكد"].includes(action)) return "confirm";
  if (["cancel", "cancelled", "canceled", "إلغاء", "الغاء"].includes(action)) return "cancel";
  if (["reschedule", "change", "تغيير", "تأجيل"].includes(action)) return "reschedule";
  if (["slot_accept", "accept_slot", "accept", "قبول"].includes(action)) return "slot_accept";
  if (["slot_decline", "decline_slot", "decline", "رفض"].includes(action)) return "slot_decline";
  if (["opt_out", "stop", "unsubscribe", "إيقاف", "ايقاف"].includes(action)) return "opt_out";
  return "unknown";
}

export interface WaitlistCandidate {
  id: string;
  doctorId: string | null;
  serviceId: string | null;
  durationMinutes: number;
  earliestDate: string | null;
  latestDate: string | null;
  preferredTimeFrom: string | null;
  preferredTimeTo: string | null;
  acceptsSameDay: boolean;
  priority: number;
  status: string;
  createdAt: Date | string;
}

export interface CancelledSlot {
  doctorId: string | null;
  serviceId: string | null;
  durationMinutes: number | null;
  date: string;
  time: string;
}

function timeToMinutes(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2})/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function waitlistMatchesSlot(
  entry: WaitlistCandidate,
  slot: CancelledSlot,
  today: string,
): boolean {
  if (entry.status !== "waiting") return false;
  if (entry.doctorId && slot.doctorId && entry.doctorId !== slot.doctorId) return false;
  if (entry.serviceId && slot.serviceId && entry.serviceId !== slot.serviceId) return false;
  if (slot.durationMinutes && entry.durationMinutes > slot.durationMinutes) return false;
  if (entry.earliestDate && slot.date < entry.earliestDate) return false;
  if (entry.latestDate && slot.date > entry.latestDate) return false;
  if (slot.date === today && !entry.acceptsSameDay) return false;

  const slotMinutes = timeToMinutes(slot.time);
  const from = timeToMinutes(entry.preferredTimeFrom);
  const to = timeToMinutes(entry.preferredTimeTo);
  if (slotMinutes !== null && from !== null && slotMinutes < from) return false;
  if (slotMinutes !== null && to !== null && slotMinutes > to) return false;
  return true;
}

export function rankWaitlistCandidates<T extends WaitlistCandidate>(
  entries: T[],
  slot: CancelledSlot,
  today: string,
): T[] {
  return entries
    .filter((entry) => waitlistMatchesSlot(entry, slot, today))
    .sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
}

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, Number(part.value)]));
}

export function appointmentDateTime(date: string, time: string, timeZone = "Africa/Cairo"): Date {
  const normalizedTime = time.length === 5 ? `${time}:00` : time;
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute, second = 0] = normalizedTime.split(":").map(Number);
  let utc = Date.UTC(year, month - 1, day, hour, minute, second);
  // Resolve the zone offset at the candidate instant. Two passes handle DST
  // transitions without adding a date library.
  for (let i = 0; i < 2; i += 1) {
    const parts = zonedParts(new Date(utc), timeZone);
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    utc += Date.UTC(year, month - 1, day, hour, minute, second) - represented;
  }
  return new Date(utc);
}

export function dateInTimeZone(date: Date, timeZone = "Africa/Cairo"): string {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function adjustForQuietHours(
  due: Date,
  timeZone: string,
  quietStart: string,
  quietEnd: string,
): Date {
  if (!quietStart || !quietEnd || quietStart === quietEnd) return due;
  const p = zonedParts(due, timeZone);
  const minutes = p.hour * 60 + p.minute;
  const start = timeToMinutes(quietStart);
  const end = timeToMinutes(quietEnd);
  if (start === null || end === null) return due;
  const inQuiet = start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  if (!inQuiet) return due;
  const localDate = dateInTimeZone(due, timeZone);
  let target = appointmentDateTime(localDate, quietEnd, timeZone);
  if (target <= due) target = new Date(target.getTime() + 24 * 60 * 60 * 1000);
  return target;
}

export function confirmationDueAt(
  date: string,
  time: string,
  leadHours: number,
  now = new Date(),
  timeZone = "Africa/Cairo",
  quietStart?: string,
  quietEnd?: string,
): Date {
  let due = new Date(appointmentDateTime(date, time, timeZone).getTime() - leadHours * 60 * 60 * 1000);
  if (quietStart && quietEnd) due = adjustForQuietHours(due, timeZone, quietStart, quietEnd);
  return due < now ? now : due;
}

export function normalizeWhatsappPhone(value: string | null | undefined, defaultCountryCode = "20"): string | null {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0")) digits = `${defaultCountryCode}${digits.slice(1)}`;
  else if (digits.length === 10 && defaultCountryCode === "20" && digits.startsWith("1")) digits = `20${digits}`;
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

export function recoveryRetryDelayMinutes(attempt: number): number | null {
  return [5, 15, 45][attempt - 1] ?? null;
}

export function encodeRecoveryButtonPayload(action: string, contextId: string): string {
  return `recovery:${action}:${contextId}`;
}

export function decodeRecoveryButtonPayload(value: unknown): { action: RecoveryWebhookAction; contextId: string } | null {
  const match = /^recovery:([a-z_]+):(.+)$/.exec(String(value ?? ""));
  if (!match) return null;
  const action = normalizeRecoveryAction(match[1]);
  return action === "unknown" ? null : { action, contextId: match[2] };
}
