# Backup and restore

## What exists

- `.github/workflows/db-backup.yml` takes an encrypted `pg_dump` of the production
  Neon database every day at 03:00 UTC (AES-256, key in the `BACKUP_PASSPHRASE`
  repository secret) and keeps it as a GitHub Actions artifact for 30 days.
- Recovery point: up to 24 hours of data can be lost (the time since the last dump).
- Neon also keeps its own point-in-time history for the plan's retention window.
  That is a separate, faster way to recover from a mistake and is not tested here.

## Restore, step by step

You need `openssl`, `gzip` and `psql` 17 or newer, the artifact zip from the Actions
run page, and the passphrase.

1. Create a new, empty database (a Neon branch or a new project, never the live one).
2. Run:
   ```
   BACKUP_PASSPHRASE='...' bash scripts/db-restore-verify.sh \
     clinicsquad_backup_YYYY-MM-DD_HH-MM-SS.sql.gz.enc  "$EMPTY_DATABASE_URL"
   ```
   It decrypts, decompresses and restores in one transaction. It refuses to run if the
   target already has tables, so it cannot overwrite live data. If anything fails,
   nothing is left half restored.
3. Check the per-table row counts it prints. Pass the live database as a third
   argument (`... "$EMPTY_DATABASE_URL" "$LIVE_DATABASE_URL"`) to also compare schema,
   row counts and a content hash per table (add `STRICT=0` if the live database kept
   changing after the dump).
4. To go live on the restored copy, point `DATABASE_URL` of the API project at it.
   That is a production change: do it only with the owner's explicit approval.

## How it is tested

- `tests/ops/backup-restore.test.mjs` (`pnpm run test:backup-restore`) takes a dump
  with the same pipeline as the workflow, restores it into a new empty database and
  checks it. It runs on throwaway local data and refuses to run against a Neon URL.
  Cases: restore matches the source (schema, row counts, content hash); wrong
  passphrase fails and restores nothing; damaged file fails and restores nothing;
  non-empty target is refused; data in the source that the backup lacks is detected.
- The nightly workflow now ends with a "Restore drill": it restores the fresh dump
  into a throwaway PostgreSQL container that exists only for that job, and fails the
  run if the restore errors or the schema differs. The drill runs after the upload,
  so a failed drill never costs the backup.

## Result of the drill on test data (local, PostgreSQL 17.12)

6 of 6 cases pass. Before this change there was no restore script, no restore test
and no restore step: the backup was only checked to decrypt and be a valid gzip file.
The seeded data is small (3 accounts and their clinics, login events), so most tables
are empty in the test. It proves the pipeline and the schema round trip, not the
content of every table. The nightly drill covers the real data.

## What is still not covered

- A real production dump has never been restored. The nightly drill will do that
  automatically once this is merged, in a throwaway container. Neon-specific objects
  in the dump (for example extensions) could make the first real drill fail; that
  would be a finding, not a data problem. Run the workflow once by hand after merge
  to see it.
- The drill container is plain PostgreSQL, not a Neon branch. A restore into a Neon
  branch before a real recovery is still worth doing once; it needs the owner's
  approval because it uses real data on the production project.
- Backups live only as artifacts of this public repository, encrypted. There is no
  off-site copy, and nobody but the secret holder knows the passphrase. If the
  passphrase is lost, every backup is unreadable. Store it somewhere safe outside GitHub.
- Artifacts expire after 30 days, and a GitHub outage or repository deletion loses them.
