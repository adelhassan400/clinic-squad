import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isPreActivationClinicStatus,
  canAccessFinance,
  dashboardForRole,
  FINANCE_ROLES,
  redactPatientForRole,
  canWaivePayment,
  canVoidPayment,
  FINANCE_WAIVE,
  FINANCE_VOID,
} from "../src/lib/access-policy.ts";

test("pending and pending_approval clinics are pre-activation", () => {
  assert.equal(isPreActivationClinicStatus("pending"), true);
  assert.equal(isPreActivationClinicStatus("pending_approval"), true);
});

test("active, blocked, deactivated and missing statuses are not pre-activation", () => {
  for (const s of ["active", "blocked", "deactivated", "", undefined, null]) {
    assert.equal(isPreActivationClinicStatus(s), false);
  }
});

test("only admin and superadmin roles can access finance (founding owner is allowed by ownership, not role)", () => {
  assert.deepEqual([...FINANCE_ROLES].sort(), ["admin", "superadmin"]);
  for (const r of ["doctor", "nurse", "assistant", "secretary", "", undefined, null]) {
    assert.equal(canAccessFinance(r), false);
  }
});

test("dashboard keeps finance figures for finance roles and zeroes them otherwise", () => {
  const s = { totalPatients: 6, monthlyRevenue: 1200, monthlyExpenses: 300 };
  assert.deepEqual(dashboardForRole(s, "admin"), s);
  for (const r of ["doctor", "secretary", "nurse", "assistant"]) {
    assert.deepEqual(dashboardForRole(s, r), { totalPatients: 6, monthlyRevenue: 0, monthlyExpenses: 0 });
  }
  assert.equal(s.monthlyRevenue, 1200);
});

test("manager sees booking data only; medical fields are removed, others untouched", () => {
  const p = { id: "p1", name: "N", phone: "1", age: 30, diagnosis: "d", clinicalNotes: "c", chronicConditions: "x", allergies: "a", bloodType: "O+", notes: "n", status: "waiting" };
  assert.deepEqual(redactPatientForRole(p, "manager"), { ...p, diagnosis: null, clinicalNotes: null, chronicConditions: null, allergies: null, bloodType: null, notes: null });
  assert.deepEqual(redactPatientForRole(p, "secretary"), { ...p, diagnosis: null, clinicalNotes: null, chronicConditions: null });
  assert.deepEqual(redactPatientForRole(p, "doctor"), p);
  assert.equal(p.diagnosis, "d");
});

// v7.1: waive and void are owner-level by identity, never by role. Adel's
// Dec 11 approval keeps them with the clinic owner only: no role grants them,
// and the platform superadmin is not included.
test("waiving and voiding are granted only to the clinic owner", () => {
  assert.equal(canWaivePayment(true), true);
  assert.equal(canVoidPayment(true), true);
  assert.equal(canWaivePayment(false), false);
  assert.equal(canVoidPayment(false), false);
});

test("a support session never holds the waive or void capability", () => {
  // Even as the owner's identity, and even after the session is escalated.
  assert.equal(canWaivePayment(true, true), false);
  assert.equal(canVoidPayment(true, true), false);
  assert.equal(canWaivePayment(false, true), false);
  assert.equal(canVoidPayment(false, true), false);
});

test("the capability names match the design", () => {
  assert.equal(FINANCE_WAIVE, "finance.waive");
  assert.equal(FINANCE_VOID, "finance.void");
});
