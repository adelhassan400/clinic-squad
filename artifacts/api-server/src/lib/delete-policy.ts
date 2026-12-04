import type { Response } from "express";

// Permanent deletion of patients, appointments, prescriptions and lab results is
// switched off for every clinic role, superadmin included. The routes stay so
// callers get a clear 403 instead of a 404, and nothing here touches the database.
// Archiving is a separate, later change.
export const PERMANENT_DELETE_DISABLED_MESSAGE = "Permanent deletion is disabled";
export const PERMANENT_DELETE_DISABLED_CODE = "PERMANENT_DELETE_DISABLED";

export function rejectPermanentDelete(res: Response): Response {
  return res.status(403).json({
    error: PERMANENT_DELETE_DISABLED_MESSAGE,
    code: PERMANENT_DELETE_DISABLED_CODE,
  });
}
