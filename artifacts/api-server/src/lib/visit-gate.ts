// The visit queue gate, as pure decisions.
//
// No database and no request objects live here on purpose, so every rule can be
// unit tested on its own. The role is deliberately absent from `decideQueue`:
// no role bypasses the gate, and the missing parameter is what guarantees it.
// An owner can waive or void (a separate, audited action) but cannot queue an
// unpaid visit by virtue of being an owner.
//
// The database enforces the same rule at commit time (see the deferred
// constraint trigger `visits_condition_invariant` in
// `lib/db/migrations/20261205_visits_schema.sql`): a queued visit must carry a
// paid cash row or an active waiver for that same visit. These decisions exist
// so the desk gets a clear 409 code instead of a raw 23514, and so the API
// refuses before any write.

export const VISIT_GATE_CODES = [
  "payment_required",
  "waiver_required",
  "price_not_configured",
  "already_queued",
  "invalid_state",
  "invalid_reason",
  "invalid_amount",
  "already_waived",
  "not_owner",
  "cannot_collect",
  "visit_not_found",
  "legacy_row_read_only",
  "already_paid",
  "visit_not_today",
  "support_session_not_allowed",
] as const;

export type VisitGateCode = (typeof VISIT_GATE_CODES)[number];

/** A refusal the routes turn into `{ error, code }` with its own status. */
export class VisitGateError extends Error {
  readonly code: VisitGateCode;
  readonly status: number;

  constructor(code: VisitGateCode, status: number, message: string) {
    super(message);
    this.name = "VisitGateError";
    this.code = code;
    this.status = status;
  }
}

export type VisitStatus =
  | "open"
  | "queued"
  | "in_progress"
  | "completed"
  | "cancelled";

export type Decision = { ok: true } | { ok: false; error: VisitGateError };

const ok: Decision = { ok: true };

function refuse(code: VisitGateCode, status: number, message: string): Decision {
  return { ok: false, error: new VisitGateError(code, status, message) };
}

export const WAIVER_REASON_MIN = 3;
export const WAIVER_REASON_MAX = 200;

/**
 * Normalises a waiver or cancellation reason the way it is stored: trimmed, so
 * a reason of three spaces is not a documented reason.
 */
export function normaliseReason(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

export function isReasonValid(raw: unknown): boolean {
  const reason = normaliseReason(raw);
  return reason.length >= WAIVER_REASON_MIN && reason.length <= WAIVER_REASON_MAX;
}

/**
 * The queue gate. One rule for all three routes that can put a patient in the
 * queue: register-and-queue, PATCH status=waiting and bulk check-in.
 *
 *   paid    -> only when the payment is a paid cash row linked to THIS visit
 *   free    -> only with an active waiver for THIS visit
 *   unpaid  -> refused, payment_required
 *   price_not_configured -> refused, price_not_configured
 */
export function decideQueue(condition: {
  visitStatus: VisitStatus | null;
  paymentStatus: string | null;
  paidCashLinkedToVisit: boolean;
  activeWaiver: boolean;
}): Decision {
  const { visitStatus, paymentStatus, paidCashLinkedToVisit, activeWaiver } = condition;

  if (visitStatus === null) return refuse("visit_not_found", 404, "Visit not found");
  if (visitStatus === "queued" || visitStatus === "in_progress") {
    return refuse("already_queued", 409, "This visit is already in the queue");
  }
  if (visitStatus === "completed" || visitStatus === "cancelled") {
    return refuse("invalid_state", 409, "This visit is closed and cannot be queued");
  }

  // A documented waiver is the only way a visit without money enters the queue.
  if (activeWaiver) return ok;
  // A payment counts only when it is tied to this visit, not to an older one.
  if (paidCashLinkedToVisit) return ok;

  if (paymentStatus === "price_not_configured") {
    return refuse(
      "price_not_configured",
      409,
      "This visit has no price configured. Set a price or record a waiver first.",
    );
  }
  if (paymentStatus === "free") {
    return refuse(
      "waiver_required",
      409,
      "A free visit needs a documented waiver for this visit before it can enter the queue.",
    );
  }
  return refuse(
    "payment_required",
    409,
    "This visit is not paid. Collect the payment or record a waiver first.",
  );
}

/**
 * Creating a waiver. Owner only (finance.waive), on an open visit, with a
 * 3-200 character reason, and only one active waiver per visit.
 */
export function decideWaiver(input: {
  isOwner: boolean;
  isSupportSession: boolean;
  reason: unknown;
  visitStatus: VisitStatus | null;
  activeWaiver: boolean;
}): Decision {
  if (input.isSupportSession) {
    return refuse(
      "support_session_not_allowed",
      403,
      "A support session cannot waive a payment; the clinic owner acts directly",
    );
  }
  if (!input.isOwner) {
    return refuse("not_owner", 403, "Only the clinic owner can waive a visit payment");
  }
  if (input.visitStatus === null) return refuse("visit_not_found", 404, "Visit not found");
  if (input.visitStatus !== "open") {
    return refuse(
      "invalid_state",
      409,
      "A waiver can only be created on an open visit; void or revoke the existing action first",
    );
  }
  if (input.activeWaiver) {
    return refuse("already_waived", 409, "This visit already has an active waiver");
  }
  if (!isReasonValid(input.reason)) {
    return refuse(
      "invalid_reason",
      400,
      `The waiver reason must be between ${WAIVER_REASON_MIN} and ${WAIVER_REASON_MAX} characters`,
    );
  }
  return ok;
}

/**
 * Recording a payment without changing the visit status. Desk work
 * (payment collection roles plus the founding owner), open visit, a real
 * positive amount. Zero is never recorded as money.
 */
export function decidePayment(input: {
  canCollect: boolean;
  amount: unknown;
  visitStatus: VisitStatus | null;
}): Decision {
  if (!input.canCollect) {
    return refuse("cannot_collect", 403, "This role cannot record payments");
  }
  if (input.visitStatus === null) return refuse("visit_not_found", 404, "Visit not found");
  if (input.visitStatus !== "open") {
    return refuse(
      "invalid_state",
      409,
      "A payment can only be recorded on an open visit",
    );
  }
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return refuse("invalid_amount", 400, "A recorded payment needs a positive amount");
  }
  return ok;
}

/** Voiding a recorded payment: owner only, open visit, nothing to void refused. */
export function decideVoid(input: {
  isOwner: boolean;
  isSupportSession: boolean;
  visitStatus: VisitStatus | null;
  hasPaidCash: boolean;
}): Decision {
  if (input.isSupportSession) {
    return refuse(
      "support_session_not_allowed",
      403,
      "A support session cannot void a payment; the clinic owner acts directly",
    );
  }
  if (!input.isOwner) {
    return refuse("not_owner", 403, "Only the clinic owner can void a recorded payment");
  }
  if (input.visitStatus === null) return refuse("visit_not_found", 404, "Visit not found");
  if (input.visitStatus !== "open") {
    return refuse("invalid_state", 409, "A payment can only be voided on an open visit");
  }
  if (!input.hasPaidCash) {
    return refuse("invalid_state", 409, "There is no recorded payment to void on this visit");
  }
  return ok;
}

/** Revoking a waiver: owner only, open visit, an active waiver, a real reason. */
export function decideRevokeWaiver(input: {
  isOwner: boolean;
  isSupportSession: boolean;
  reason: unknown;
  visitStatus: VisitStatus | null;
  activeWaiver: boolean;
}): Decision {
  if (input.isSupportSession) {
    return refuse(
      "support_session_not_allowed",
      403,
      "A support session cannot revoke a waiver; the clinic owner acts directly",
    );
  }
  if (!input.isOwner) {
    return refuse("not_owner", 403, "Only the clinic owner can revoke a waiver");
  }
  if (input.visitStatus === null) return refuse("visit_not_found", 404, "Visit not found");
  if (input.visitStatus !== "open") {
    return refuse("invalid_state", 409, "A waiver can only be revoked on an open visit");
  }
  if (!input.activeWaiver) {
    return refuse("invalid_state", 409, "This visit has no active waiver");
  }
  if (!isReasonValid(input.reason)) {
    return refuse(
      "invalid_reason",
      400,
      `The revoke reason must be between ${WAIVER_REASON_MIN} and ${WAIVER_REASON_MAX} characters`,
    );
  }
  return ok;
}
