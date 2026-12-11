import { Router } from "express";
import { and, eq, sql } from "drizzle-orm";
import { db, cashTransactionsTable } from "@workspace/db";
import { requireAuth, requireActiveClinic, requireFinanceAccess, isClinicFounder } from "../middlewares/auth.js";
import { canChangeCashStatus } from "../lib/access-policy.js";
import { visitGateEnabled } from "../services/visit.service.js";

const router = Router({ mergeParams: true });
router.use(requireAuth, requireActiveClinic);

const PAYMENT_METHODS = ["cash", "vodafone_cash", "instapay", "card", "other"];

function formatEgyptDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

// Daily cash shift totals and the transaction list are financial reports:
// owner-level roles and the founding owner only (see FINANCIAL_RBAC.md).
router.get("/daily", requireFinanceAccess, async (req: any, res) => {
  const clinicId = req.params.clinicId;
  if (req.authUser?.clinicId !== clinicId && req.authUser?.role !== "superadmin") {
    return res.status(403).json({ error: "Forbidden" });
  }

  const date = typeof req.query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
    ? req.query.date
    : formatEgyptDate();

  const rows = await db
    .select()
    .from(cashTransactionsTable)
    .where(and(eq(cashTransactionsTable.clinicId, clinicId), eq(cashTransactionsTable.shiftDate, date)))
    .orderBy(sql`${cashTransactionsTable.createdAt} ASC`);

  const paid = rows.filter((row) => row.status === "paid");
  const free = rows.filter((row) => row.status === "free");
  const unpaid = rows.filter((row) => row.status === "unpaid");
  const totalCollected = paid.reduce((sum, row) => sum + Number(row.amount), 0);

  return res.json({
    date,
    shiftDate: date,
    totalCollected: totalCollected.toFixed(2),
    paidCount: paid.length,
    freeCount: free.length,
    unpaidCount: unpaid.length,
    transactionCount: rows.length,
    transactions: rows,
  });
});

// Status changes follow the financial permission matrix: collecting (paid) is
// desk work, waiving (free) and voiding (back to unpaid) are owner-level.
router.patch("/:transactionId/status", async (req: any, res) => {
  const clinicId = req.params.clinicId;
  const transactionId = req.params.transactionId;
  if (req.authUser?.clinicId !== clinicId && req.authUser?.role !== "superadmin") {
    return res.status(403).json({ error: "Forbidden" });
  }
  const status = req.body?.status;
  // v7.1: this endpoint only records a collection. Waiving or voiding is a
  // visit action with an owner-only rule and an audit row, never a ledger edit.
  if (visitGateEnabled() && status !== "paid") {
    return res.status(409).json({
      error:
        "This endpoint only records a payment. Use the visit waiver or void action to waive or void.",
      code: "financial_action_required",
    });
  }
  if (!["paid", "free", "unpaid"].includes(status)) {
    return res.status(400).json({ error: "Status must be paid, free, or unpaid" });
  }
  const paymentMethod = req.body?.paymentMethod;
  if (paymentMethod !== undefined && paymentMethod !== null && !PAYMENT_METHODS.includes(paymentMethod)) {
    return res.status(400).json({ error: "Invalid payment method" });
  }

  const txn = (
    await db
      .select()
      .from(cashTransactionsTable)
      .where(and(eq(cashTransactionsTable.id, transactionId), eq(cashTransactionsTable.clinicId, clinicId)))
      .limit(1)
  )[0];
  if (!txn) return res.status(404).json({ error: "Cash transaction not found" });

  if (txn.status === status) {
    return res.status(409).json({ error: `Transaction is already ${status}` });
  }

  // The founding owner is owner-level even when their role is "doctor".
  const founder = await isClinicFounder(req.authUser!);
  const effectiveRole = founder ? "admin" : req.authUser!.role;
  if (!canChangeCashStatus(effectiveRole, txn.status, status)) {
    return res.status(403).json({ error: "This role cannot apply that payment status change" });
  }

  // Amounts are never rewritten on a status change, so the ledger keeps the
  // originally recorded fee; daily totals only count paid rows.
  const updates: Record<string, unknown> = { status };
  if (status === "paid") {
    updates.paymentMethod = paymentMethod ?? txn.paymentMethod ?? "cash";
  } else {
    updates.paymentMethod = null;
  }
  const updated = await db
    .update(cashTransactionsTable)
    .set(updates)
    .where(and(eq(cashTransactionsTable.id, transactionId), eq(cashTransactionsTable.clinicId, clinicId)))
    .returning();
  if (!updated[0]) return res.status(404).json({ error: "Cash transaction not found" });
  return res.json(updated[0]);
});

export default router;
