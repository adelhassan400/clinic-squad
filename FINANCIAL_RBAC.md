# Financial RBAC — permission matrix and enforcement

Backend-enforced permissions for every financial operation in ClinicSquad.
Enforcement lives in the API and service layers (`artifacts/api-server`), never
in frontend visibility. Every rule is covered by `tests/security/financial-rbac.test.mjs`.

## Roles

| Role | Who |
| --- | --- |
| founder | The clinic's creator (`clinics.owner_id`). A physician founder has role `doctor`; a non-physician founder has role `manager`. The founder is always owner-level, whatever their role. |
| admin | Legacy role kept as an alias for clinic owners created before RBAC. Owner-level. |
| manager | Non-physician clinic owner. Owner-level. |
| doctor | Added doctor. Clinical work only. |
| secretary | Reception desk. Collects payments, cannot void or see totals. |
| nurse | Clinical support. No financial rights. |
| assistant | Clinical support. No financial rights. |
| superadmin | Platform administrator. |

## Matrix

| Action | founder | admin | manager | doctor | secretary | nurse / assistant | superadmin |
| --- | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| Queue an arrival (check-in) | yes | yes | yes | yes | yes | yes | yes |
| … recording cash collected ("creating payments") | yes | yes | yes | no* | yes | no* | yes |
| … leaving the visit unpaid | yes | yes | yes | yes | no | no* | yes |
| … waiving payment (free visit) | yes | yes | yes | no | no | no | yes |
| Marking a visit or transaction paid | yes | yes | yes | no | yes | no | yes |
| Voiding / refunding (paid → unpaid) | yes | yes | yes | no | no | no | yes |
| Editing a recorded payment (amount/method/date) | yes | yes | yes | no | no | no | yes |
| Viewing individual cash transactions | yes | yes | yes | no | no | no | yes |
| Viewing daily cash shift totals | yes | yes | yes | no | no | no | yes |
| Opening / closing a cash shift | n/a — there is no shift entity; a shift is the calendar day (Africa/Cairo). Viewing it is the row above. |
| Viewing financial reports (`/finances`, `/finances/summary`, dashboard revenue) | yes | yes | yes | no | no | no | yes |
| Creating manual income/expense records | yes | yes | yes | no | no | no | yes |
| Editing / voiding manual finance records | n/a — no API endpoint exists; nobody can. |

\* A doctor, nurse or assistant who checks in a patient with "cash collected"
gets a normal unpaid check-in instead of an error; the desk collects at
checkout. Their workflow keeps working, but money is only recorded by
authorized roles.

## Cash transaction state transitions

| From → To | Meaning | Who |
| --- | --- | --- |
| unpaid → paid | collect at desk | desk roles (founder, admin, manager, secretary) |
| free → paid | collect after a waiver | desk roles |
| unpaid → free | waive payment | owner-level |
| paid → unpaid | void / refund | owner-level |
| paid → free | void with waiver | owner-level |
| free → unpaid | undo a waiver | owner-level |
| same → same | duplicate | rejected with 409 |

Amounts are never rewritten on a status change: the ledger keeps the recorded
fee for audit, and daily totals only sum `paid` rows.

## Where it is enforced

- `artifacts/api-server/src/lib/access-policy.ts` — the role sets and
  `canCollectPayment` / `canAccessFinance` / `canChangeCashStatus`.
- `artifacts/api-server/src/middlewares/auth.ts` — `requireFinanceAccess`
  (reports and daily totals) and `requirePaymentCollectionAccess`, plus the
  founding-owner lookup.
- `artifacts/api-server/src/routes/cash-transactions.ts` — daily totals behind
  `requireFinanceAccess`; status changes follow the transition table.
- `artifacts/api-server/src/routes/patients.ts` + `services/patient.service.ts` —
  payment fields and `status: "paid"` on a patient are gated at the service
  level; marking a visit paid syncs the day's cash transaction.

## Tenant isolation

Every financial route is mounted under `/api/clinics/:clinicId` behind
`requireClinicAccess` (or an explicit same-clinic check) and every query and
mutation filters by `clinic_id`. A user from clinic A gets 403 on clinic B's
financial endpoints; a transaction id from another clinic resolves 404. The
platform superadmin is the only cross-tenant role, by design.

## Walk-in amounts

A walk-in checked in without an appointment records amount 0 (there is no
configured fee server-side; per-visit-type prices live in the reception UI).
When the desk later marks the visit paid it may send `paymentAmount`; the API
honors it only to fill a zero recorded amount and to set the day's ledger row
if that row is still 0. A non-zero recorded amount (an appointment fee or an
already collected payment) is never rewritten through this path, so historical
payments stay intact for audit. With no amount sent, behavior is unchanged:
the visit is paid with amount 0 and staff adjust via owner-level edits.

## Guarantees against the common abuse paths

- **Unauthorized status changes**: every transition is checked against the
  caller's effective role (founder counts as owner-level).
- **Duplicate payments**: re-marking a paid visit paid returns 409, and
  check-in is serialized per clinic with an advisory lock, so two arrivals
  cannot create two visits or two ledger rows.
- **Cash total manipulation**: non-owner roles cannot void, waive or edit
  recorded payments; totals are computed from the ledger, never accepted from
  the client; amounts survive voiding for audit.

## Test environment

Tests run the real Express server against a throwaway PostgreSQL database
(`tests/security/financial-rbac.test.mjs`, run via `pnpm run test:security`
with `DATABASE_URL` pointing at the throwaway DB). They never touch production
data.

## Patients page check-in controls

The Add Patient form (`patients.tsx`) shows the payment box only to desk roles
(founder, admin, manager, secretary, superadmin). Owner-level roles can collect,
leave unpaid or waive. The secretary can only collect (checkbox fixed on).
Doctors, nurses and assistants send no payment fields: the visit is queued
unpaid and the desk collects at Checkout. This only aligns the UI with the
matrix above; the API checks are unchanged and remain authoritative.
