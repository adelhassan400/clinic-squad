# Backup and restore

## How backups are made (read from `.github/workflows/db-backup.yml` and the GitHub API)

- A GitHub Actions workflow runs every day at 03:00 UTC (and on demand). It runs
  `pg_dump --no-owner --no-privileges` against the production Neon database, pipes
  it through `gzip` and `openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt`, and
  uploads the result as a workflow artifact. No plain-text copy is written to disk.
- The job refuses to run without the `BACKUP_PASSPHRASE` secret, so it cannot upload
  an unencrypted file. It checks that the file decrypts and is a valid gzip stream.
  It does not restore it.
- The last 8 scheduled runs and the 3 manual runs before them succeeded. GitHub lists
  11 `db-backup-*` artifacts, from 2026-11-26 to 2026-12-04, about 24 KB each.

## Where they are stored, who can read them, how long they live

- **Storage: only as artifacts of this repository, which is public.** There is no
  second copy anywhere else (no cloud bucket, no other account).
- **Access:** anyone signed in to GitHub can download the artifacts of a public
  repository (a download without a GitHub login returns 401). So the only thing
  protecting the data is the encryption. The passphrase is a repository secret: it
  cannot be read back from GitHub, so a copy must be kept somewhere safe outside
  GitHub. If it is lost, every backup is unreadable.
- **Retention:** 30 days per artifact (`retention-days: 30` in the workflow), so the
  oldest restorable copy is about 30 days old. Recovery point: up to 24 hours of data
  can be lost. A GitHub outage, repository deletion or account loss also loses every
  backup, because there is no off-site copy.
- Neon keeps its own point-in-time history for the plan's retention window. That is
  a separate and faster way to recover from a mistake. It is not covered here.

## What the current encryption gives, and what it does not

`openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt` gives confidentiality: without
the passphrase the artifact is unreadable, and the high PBKDF2 iteration count makes
guessing a weak passphrase expensive.

It does not authenticate the file. CBC has no integrity check, so a modified
ciphertext is not reliably rejected: the gzip CRC and the SQL parser catch most
corruption, but that is accident detection, not proof that the file is the one the
backup job wrote. Anyone who can replace the artifact could make a restore produce a
different database.

For a backup that is meant to be trustworthy, authenticated encryption is the right
default:

- `age` (X25519 + ChaCha20-Poly1305) or GPG with an offline key: authenticated and
  simple to script;
- or keep `openssl` and add an HMAC-SHA256 of the ciphertext next to it, stored
  separately.

**This change does not touch the workflow, the cipher, or any secret.** Switching to
authenticated encryption means new backups in the new format and a decision about
old ones, so it needs the owner's approval first (see the end of this document).

## Restore, step by step

Requirements: `openssl`, `gzip`, `psql` 17 or newer (a PostgreSQL 17 dump contains
commands older `psql` versions do not understand), the artifact zip from the Actions
run page, the passphrase, and a new EMPTY PostgreSQL database **on the same machine**.

The script only accepts a database on this machine: `localhost`, `127.0.0.1`, `::1`
or a local socket. The check reads the whole connection URI, not just the hostname:

- the URI must be `postgres://` or `postgresql://` for a single host; a host list
  (`localhost,db.example.com`) is refused;
- only three options are accepted: `sslmode`, `connect_timeout` and
  `application_name`. `hostaddr`, `host`, `service`, `options`, `passfile`,
  `sslcert`, `sslkey`, `sslrootcert`, `target_session_attrs` and everything else are
  refused, because `hostaddr` and `service` can send a connection to another machine
  while the URI still looks local;
- libpq percent-decodes a URI before it reads it, so this check does too. Any
  percent-encoding in the host or port is refused outright (`localhost%2Cdb.example.com`,
  `%6cocalhost`, `localhost%3A5432`), because decoding it is exactly how a host list or
  another address could hide behind a local-looking name. Parameter names and values
  are decoded first and then matched: `?%68ostaddr=8.8.8.8` decodes to `hostaddr` and
  is refused as an unknown option, and an allowed option must also have a valid value
  (`sslmode` one of the six libpq modes, `connect_timeout` digits only,
  `application_name` letters, digits, `_`, `.` and `-` only);
- libpq environment variables that could redirect a connection (`PGHOSTADDR`,
  `PGHOST`, `PGSERVICE`, `PGOPTIONS`, `PGPASSWORD`, ...) are cleared before the first
  connection.

Any refusal happens before a connection is opened, so the script cannot reach
production even by mistake.

1. Create a new, empty database (never the live one).
2. Run:
   ```
   BACKUP_PASSPHRASE='...' bash scripts/db-restore-verify.sh \
     clinicsquad_backup_YYYY-MM-DD_HH-MM-SS.sql.gz.enc  "$EMPTY_DATABASE_URL"
   ```
   It decrypts, decompresses and restores in one transaction, so a failure leaves
   nothing half restored. It refuses to run if the target already holds any user
   object: a table, view, materialized view, sequence, function, domain, enum or
   composite type, an extra schema, or an extension other than `plpgsql`. A leftover
   function or type can make the dump fail halfway, and a leftover object of the same
   name would silently sit next to the restored data, so none of them is allowed.
3. Read the per-table row counts it prints. To also compare with another database
   (for example a copy of the live one), pass it as a third argument. The script then
   compares the full schema definitions - tables, every column with its position,
   type, length, precision, nullability, default and identity, every index
   definition, every constraint definition, every sequence, views, row level
   security flags and policies, triggers, functions (signature, result, language,
   volatility, security definer and a SHA-256 of the body) and installed extensions -
   and a row count plus SHA-256 content hash per table. Add `STRICT=0` if the source kept changing after
   the dump: row differences are then warnings, schema differences still fail.
4. Pointing the application at the restored database (`DATABASE_URL` of the API
   project) is a production change. Do it only with the owner's explicit approval.

Failure modes the script handles (each one has a test): wrong passphrase, truncated
or damaged file, a target that is not empty, a schema definition that differs while
the row counts are identical, restored data that differs from the source, a database
that is not on this machine, a URI that hides an external address in `hostaddr` or a
host list, and a URI with an unexpected connection option. Failure modes it does not remove: a lost
passphrase, an expired artifact, a `psql` older than 17, and a tampered artifact that
still passes gzip (see the encryption section).

## What the schema comparison covers, and what it does not

Compared, as sorted definition lines, so a change shows up even when every row count
is identical: tables; every column with position, type, type name, length, precision,
scale, nullability, default and identity; indexes (full definition, so a changed
predicate or operator class is visible); constraints (full definition); sequences
(type, start, min, max, increment, cycle); views; row level security flags; policies;
triggers; functions (identity arguments, result type, language, volatility, security
definer, SHA-256 of the body); installed extensions and versions.

**Not compared**, and therefore not protected by this check:

- owners, grants and column privileges (`GRANT`/`REVOKE`), default privileges;
- comments, tablespace and storage parameters, statistics targets;
- the current value of each sequence (`last_value`), which the dump does set but this
  comparison ignores;
- data inside large objects;
- any schema other than `public`, including table content outside it;
- text search configurations, custom collations, domains and composite types,
  publications and subscriptions, event triggers;
- row level security `USING` expressions are compared as text, not as behaviour.

The empty-target check has its own limits: it looks at one database, so objects in
another database on the same server are invisible to it; it does not compare the
target's encoding, collation or locale with the source; it does not look at objects
owned by other roles in schemas it treats as system schemas; and it cannot tell a
`public` schema that already has a different owner or different grants, because a
schema itself is not counted. It does catch the objects that would actually collide
with a restore.

The row comparison covers every table in `public` and hashes the whole row, so data
differences are caught even when the counts match. What it does not prove is that the
restored database behaves identically for the application: that needs a smoke test
against the restored copy, which is a production-adjacent step and is not part of this
change.

## How it is tested (synthetic data only)

`tests/ops/backup-restore.test.mjs` (`pnpm run test:backup-restore`) creates three
throwaway accounts with their clinics, takes a dump with the same pipeline as the
workflow, and restores it into a new empty database. Safety guards run before
anything else:

- `DATABASE_URL` must be a **local** host (`localhost`, `127.0.0.1`, `::1`) with no
  connection option other than `sslmode`, `connect_timeout` and `application_name`;
  anything else is refused, and nothing is connected;
- the database name must contain `test` (for example `cs_test`), so a shared or
  production database name cannot be used by accident;
- `NODE_ENV=production` is refused;
- the database named in `DATABASE_URL` is used **only as a schema template**. The test
  copies it into a temporary database, does all the seeding, dumping and restoring
  there, and drops it at the end. It prints a fingerprint of the template database
  (a dump hash covering schema, data and sequence values) taken before and after the
  run, and fails if the two differ.

Cases:

1. restore matches the source: schema definitions, row counts and content hash;
2. wrong passphrase fails and restores nothing;
3. damaged file fails and restores nothing;
4. a non-empty target is refused;
5. a database that is not on this machine is refused before connecting;
6. a schema difference with identical row counts is caught (an added index and a
   changed column default);
7. data in the source that the backup does not have is detected (strict mode fails,
   `STRICT=0` warns), and the synthetic user it edits is put back in a `finally`;
8. a target that holds a function, a schema or a sequence but no tables is refused;
9. a local-looking URI with `?hostaddr=8.8.8.8` is refused;
10. a URI listing two hosts is refused;
11. `?service=` and `?options=` are refused;
12. percent-encoded forms are refused: `localhost%2Cdb.example.com`, `%6cocalhost`,
    `localhost%3A5432` and `?%68ostaddr=8.8.8.8`;
13. the allowed options still work (`?sslmode=disable&connect_timeout=10` restores
    and verifies);
14. `PGHOSTADDR`/`PGHOST`/`PGSERVICE` in the environment cannot redirect the
    connection: a restore still verifies locally;
15. the template database fingerprint is identical before and after the run.

Cleanup: the test drops every temporary database it created (including the seeded
copy), prints how many were left behind and fails if any remain, and fails if the
template database changed. Result on PostgreSQL 17.12: 15 of 15 pass. Before this change there was no
restore script and no restore test: the backup was only checked to decrypt and be
valid gzip. The seeded data is small, so most tables are empty in the test. It proves
the pipeline and the schema round trip, not the content of every production table.

The content hash is a SHA-256 per row over the row's canonical JSON (so column names
are part of what is hashed and no separator can appear inside a value), then a
SHA-256 over the sorted concatenation of those digests. No MD5, and no concatenation
of raw text.

## An off-site encrypted backup: a practical plan

Nothing here is implemented in this change. It is a plan for approval.

1. Keep the daily GitHub artifact as it is.
2. On a machine the owner controls, run a small scheduled job that, with its own
   GitHub token, downloads the newest `db-backup-*` artifact and re-encrypts nothing
   - the file is already encrypted. Verify it decrypts (`openssl enc -d ... | gzip -t`).
3. Upload that file to storage in a **different account and provider** from GitHub,
   for example an object bucket (Cloudflare R2, Backblaze B2, S3) or a NAS at the
   clinic, with versioning and a lifecycle rule that keeps 30 daily and 12 monthly
   copies. Use credentials that belong to that storage only, never the database.
4. Keep the passphrase somewhere separate from both copies: a password manager entry
   owned by the clinic, or a sealed copy offline. The passphrase is the single point
   of failure for every copy.
5. Once a month, restore the newest off-site copy into an empty local database with
   this script, and record the row counts. A backup nobody restored is a guess.
6. When the encryption moves to `age` or GPG, the off-site job is the natural place
   to do it, because it can hold the public key while the private key stays offline.

## Not done, and needs the owner's separate approval

- Restoring a real production backup anywhere (a Neon branch, a container, a laptop).
  This change deliberately does not do it, and does not add any workflow that reads
  or restores real production data.
- Adding a scheduled restore check against real data. A design option if approved
  later: restore the latest artifact on a machine the owner controls, never inside
  the public repository's workflows.
- Changing the backup encryption to authenticated encryption, or changing any
  workflow setting or production secret.
- An off-site encrypted copy, as described above.
