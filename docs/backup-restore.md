# Backup and restore

## How backups are made (read from `.github/workflows/db-backup.yml` and the GitHub API)

- A GitHub Actions workflow runs every day at 03:00 UTC (and on demand). It runs
  `pg_dump --no-owner --no-privileges` against the production Neon database, pipes
  it through `gzip` and `openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt`, and
  uploads the result as a workflow artifact. No plain-text copy is written to disk.
- The job refuses to run without the `BACKUP_PASSPHRASE` secret, so it cannot upload an
  unencrypted file. It checks that the file decrypts and is a valid gzip stream.
  It does not restore it.
- The last 8 scheduled runs and the 3 manual runs before them succeeded. GitHub lists
  11 `db-backup-*` artifacts, from 2026-11-26 to 2026-12-04, about 24 KB each.

## Where they are stored, who can read them, how long they live

- **Storage: only as artifacts of this repository, which is public.** There is no
  second copy anywhere else (no cloud bucket, no other account).
- **Access:** anyone signed in to GitHub can download the artifacts of a public
  repository (a download without a GitHub login returns 401). So the only thing
  protecting the data is the encryption: AES-256 with a key derived from the
  passphrase (PBKDF2, 600000 iterations). The passphrase must therefore be long and
  random. Anyone who gets it, with the artifact, can read every patient record.
  The passphrase is a repository secret: it cannot be read back from GitHub, so it
  must also be kept somewhere safe outside GitHub. If it is lost, every backup is
  unreadable.
- **Retention:** 30 days per artifact (`retention-days: 30` in the workflow), so the
  oldest restorable copy is about 30 days old. Recovery point: up to 24 hours of data
  can be lost. A GitHub outage, repository deletion or account loss also loses every
  backup, because there is no off-site copy.
- Neon keeps its own point-in-time history for the plan's retention window. That is
  a separate and faster way to recover from a mistake. It is not covered here.

## Restore, step by step

Requirements: `openssl`, `gzip`, `psql` 17 or newer (a PostgreSQL 17 dump contains
commands older `psql` versions do not understand), the artifact zip from the Actions
run page, the passphrase, and a new EMPTY PostgreSQL database.

1. Create a new, empty database (never the live one).
2. Run:
   ```
   BACKUP_PASSPHRASE='...' bash scripts/db-restore-verify.sh \
     clinicsquad_backup_YYYY-MM-DD_HH-MM-SS.sql.gz.enc  "$EMPTY_DATABASE_URL"
   ```
   It decrypts, decompresses and restores in one transaction, so a failure leaves
   nothing half restored. It refuses to run if the target already has any table.
3. Read the per-table row counts it prints. To also compare with another database
   (for example a copy of the live one), pass it as a third argument. The script then
   compares schema (tables, columns, indexes, constraints, sequences) and a row count
   and content hash per table. Add `STRICT=0` if the source kept changing after the
   dump: differences are then warnings.
4. Pointing the application at the restored database (`DATABASE_URL` of the API
   project) is a production change. Do it only with the owner's explicit approval.

Failure modes the script handles (each one has a test): wrong passphrase, truncated
or damaged file, a target that is not empty, restored data that differs from the
source. Failure modes it does not remove: a lost passphrase, an expired artifact, a
`psql` older than 17.

## How it is tested (synthetic data only)

`tests/ops/backup-restore.test.mjs` (`pnpm run test:backup-restore`) creates three
throwaway accounts with their clinics in a local database, takes a dump with the same
pipeline as the workflow, and restores it into a new empty database. It refuses to run
when `DATABASE_URL` points at Neon. Cases:

1. restore matches the source: schema, row counts and content hash;
2. wrong passphrase fails and restores nothing;
3. damaged file fails and restores nothing;
4. a non-empty target is refused;
5. data in the source that the backup does not have is detected (strict mode fails,
   `STRICT=0` warns).

Result on PostgreSQL 17.12: 6 of 6 pass. Before this change there was no restore
script and no restore test: the backup was only checked to decrypt and be valid gzip.
The seeded data is small, so most tables are empty in the test. It proves the
pipeline and the schema round trip, not the content of every production table.

## Not done, and needs the owner's separate approval

- Restoring a real production backup anywhere (a Neon branch, a container, a laptop).
  This change deliberately does not do it, and does not add any workflow that reads
  or restores real production data.
- Adding a scheduled restore check against real data. A design option if approved
  later: restore the latest artifact on a machine the owner controls, never inside
  the public repository's workflows.
- An off-site encrypted copy (for example a private bucket) and a stored copy of the
  passphrase outside GitHub.
