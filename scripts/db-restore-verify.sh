#!/usr/bin/env bash
# Restore an encrypted Clinic Squad backup into an EMPTY database and verify it.
#
#   BACKUP_PASSPHRASE=... bash scripts/db-restore-verify.sh BACKUP.sql.gz.enc TARGET_URL [SOURCE_URL]
#
# TARGET_URL  an empty database. The script refuses to run if it already has tables,
#             so it can never overwrite live data. NEVER pass the production URL.
# SOURCE_URL  optional. When given, the restored copy is compared with it:
#             schema (tables, columns, indexes, constraints, sequences) and, per
#             table, the row count and a content hash.
#
# STRICT=1 (default) fails on any row difference. STRICT=0 (used for the nightly
# check against live production, which keeps changing after the dump) only warns
# about row differences; a restore error, a missing table or a schema difference
# always fails.
#
# Needs: openssl, gzip, psql (17 or newer, to read a pg_dump 17 file).
set -euo pipefail

FILE="${1:-}"; TARGET="${2:-}"; SOURCE="${3:-}"
STRICT="${STRICT:-1}"
PSQL="${PSQL:-psql}"
[ -n "$FILE" ] && [ -n "$TARGET" ] || { echo "usage: BACKUP_PASSPHRASE=... $0 BACKUP.sql.gz.enc TARGET_URL [SOURCE_URL]" >&2; exit 2; }
[ -f "$FILE" ] || { echo "FAIL: backup file not found: $FILE" >&2; exit 2; }
[ -n "${BACKUP_PASSPHRASE:-}" ] || { echo "FAIL: BACKUP_PASSPHRASE is not set" >&2; exit 2; }

q() { "$PSQL" "$1" -X -A -t -v ON_ERROR_STOP=1 -c "$2"; }

existing=$(q "$TARGET" "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')")
if [ "$existing" != "0" ]; then
  echo "FAIL: target database is not empty ($existing tables). Refusing to restore into it." >&2
  exit 2
fi

echo "1/4 decrypt, decompress, restore (single transaction)"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in "$FILE" \
  | gzip -dc \
  | "$PSQL" "$TARGET" -X -q -v ON_ERROR_STOP=1 --single-transaction -f - >/dev/null

echo "2/4 restored database"
tables=$(q "$TARGET" "select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'")
echo "    public tables: $tables"
[ "$tables" -gt 0 ] || { echo "FAIL: restore produced no tables" >&2; exit 1; }

shape_sql="select 'tables', count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'
union all select 'columns', count(*) from information_schema.columns where table_schema='public'
union all select 'indexes', count(*) from pg_indexes where schemaname='public'
union all select 'constraints', count(*) from pg_constraint c join pg_namespace n on n.oid=c.connamespace where n.nspname='public'
union all select 'sequences', count(*) from information_schema.sequences where sequence_schema='public' order by 1"

row_report() { # url -> lines "table|count|hash"
  local url="$1" t
  for t in $(q "$url" "select tablename from pg_tables where schemaname='public' order by 1"); do
    printf '%s|' "$t"
    q "$url" "select count(*) || '|' || coalesce(md5(string_agg(x::text, '~' order by x::text)), '-') from public.\"$t\" x"
  done
}

echo "3/4 row counts in the restored copy"
row_report "$TARGET" > /tmp/restore-target.$$
awk -F'|' '{printf "    %-34s %s rows\n", $1, $2}' /tmp/restore-target.$$

if [ -z "$SOURCE" ]; then
  rm -f /tmp/restore-target.$$
  echo "4/4 no SOURCE_URL given: restore succeeded, nothing to compare against"
  echo "RESULT: RESTORE OK (not compared)"
  exit 0
fi

echo "4/4 compare with source"
fail=0
if ! diff <(q "$SOURCE" "$shape_sql") <(q "$TARGET" "$shape_sql") >/tmp/restore-shape.$$; then
  echo "FAIL: schema differs between source and restored copy:" >&2; cat /tmp/restore-shape.$$ >&2; fail=1
else
  echo "    schema matches (tables, columns, indexes, constraints, sequences)"
fi
row_report "$SOURCE" > /tmp/restore-source.$$
if ! diff /tmp/restore-source.$$ /tmp/restore-target.$$ >/tmp/restore-rows.$$; then
  if [ "$STRICT" = "1" ]; then
    echo "FAIL: row data differs (table|count|hash, < source, > restored):" >&2; cat /tmp/restore-rows.$$ >&2; fail=1
  else
    echo "WARN: row data differs. Expected if the source changed after the dump was taken:"; cat /tmp/restore-rows.$$
  fi
else
  echo "    every table has the same row count and content hash"
fi
missing=$(comm -23 <(cut -d'|' -f1 /tmp/restore-source.$$ | sort) <(cut -d'|' -f1 /tmp/restore-target.$$ | sort))
[ -z "$missing" ] || { echo "FAIL: tables missing after restore: $missing" >&2; fail=1; }
rm -f /tmp/restore-*.$$
if [ "$fail" = "0" ]; then echo "RESULT: RESTORE VERIFIED"; else echo "RESULT: RESTORE FAILED VERIFICATION" >&2; exit 1; fi
