import { and, desc, eq, isNull, lte, or } from "drizzle-orm";
import { db } from "@workspace/db";
import { clinicVisitPricesTable } from "@workspace/db/schema";

/**
 * Resolve the current price for a visit: the newest row whose effective_from
 * is not in the future. A doctor-specific row always beats the clinic-wide
 * one for the same visit type. Returns null when nothing is configured —
 * callers must treat that as "price_not_configured", never as zero.
 */
export async function resolveVisitPrice(
  clinicId: string,
  visitType: string,
  doctorId: string | null,
  tx: any = db,
) {
  const rows = await tx
    .select()
    .from(clinicVisitPricesTable)
    .where(
      and(
        eq(clinicVisitPricesTable.clinicId, clinicId),
        eq(clinicVisitPricesTable.visitType, visitType),
        lte(clinicVisitPricesTable.effectiveFrom, new Date()),
        doctorId
          ? or(eq(clinicVisitPricesTable.doctorId, doctorId), isNull(clinicVisitPricesTable.doctorId))
          : isNull(clinicVisitPricesTable.doctorId),
      ),
    )
    .orderBy(desc(clinicVisitPricesTable.effectiveFrom), desc(clinicVisitPricesTable.createdAt))
    .limit(20);
  return rows.find((r: any) => doctorId && r.doctorId === doctorId) ?? rows[0] ?? null;
}
