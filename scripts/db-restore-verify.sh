#!/usr/bin/env bash
# Restore an encrypted Clinic Squad backup into an EMPTY LOCAL database and verify it.
#
#   BACKUP_PASSPHRASE=... bash scripts/db-restore-verify.sh BACKUP.sql.gz.enc TARGET_URL [SOURCE_URL]
#
# TARGET_URL  an empty database on this machine (localhost, 127.0.0.1 or ::1).
#             The script refuses a target that already has tables, so it can never
#             overwrite live data.
# SOURCE_URL  optional. When given, the restored copy is compared with it: the full
#             schema definitions (tables, columns with type, nullability and default,
#             indexes, constraints, sequences) and, per table, the row count and a
#             SHA-256 content hash.
#
# Local only. Both URLs must point at this machine. Any other host is refused
# before a single connection is opened, so this script cannot reach a remote or
# production database even by mistake.
#
# STRICT=1 (default) fails on any row difference. STRICT=0 only warns about row
# differences, for when the comparison database keeps changing after the dump was
# taken; a restore error, a schema difference or a missing table always fails.
#
# Needs: openssl, gzip, psql (17 or newer, to read a pg_dump 17 file).
set -euo pipefail

FILE="${1:-}"; TARGET="${2:-}"; SOURCE="${3:-}"
STRICT="${STRICT:-1}"
PSQL="${PSQL:-psql}"
[ -n "$FILE" ] && [ -n "$TARGET" ] || { echo "usage: BACKUP_PASSPHRASE=... $0 BACKUP.sql.gz.enc TARGET_URL [SOURCE_URL]" >&2; exit 2; }
[ -f "$FILE" ] || { echo "FAIL: backup file not found: $FILE" >&2; exit 2; }
[ -n "${BACKUP_PASSPHRASE:-}" ] || { echo "FAIL: BACKUP_PASSPHRASE is not set" >&2; exit 2; }

# --- local only guard (runs before any connection) --------------------------
local_host() { # postgresql://user:pass@host:port/db -> host (empty means a local socket)
  local u="$1"
  u="${u#*://}"
  case "$u" in *@*) u="${u##*@}" ;; esac
  case "$u" in */*) u="${u%%/*}" ;; esac
  case "$u" in *,*) u="${u%%,*}" ;; esac
  case "$u" in
    \[*\]*) u="${u#\[}"; u="${u%%\]*}" ;;
    \[*)    u="${u#\[}" ;;
    *)      u="${u%%:*}" ;;
  esac
  printf '%s' "$u"
}
check_local() { # name url
  local name="$1" url="$2" h
  [ -n "$url" ] || return 0
  h="$(local_host "$url")"
  case "$h" in
    ""|localhost|127.0.0.1|::1) ;;
    *) echo "FAIL: $name host \"$h\" is not local. This script only restores into a database on this machine (localhost, 127.0.0.1 or ::1), so it cannot touch a remote or production database." >&2; exit 2 ;;
  esac
}
check_local TARGET "$TARGET"
check_local SOURCE "$SOURCE"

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

# Full definitions, not counts: a column that changed type, a new index or a
# different default shows up as a line that exists on one side only.
schema_sql="
select 'table|'||table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE'
union all
select 'column|'||table_name||'|'||ordinal_position||'|'||column_name||'|'||data_type||'|'||coalesce(udt_name,'')||'|'||coalesce(character_maximum_length::text,'')||'|'||coalesce(numeric_precision::text,'')||'|'||coalesce(numeric_scale::text,'')||'|'||is_nullable||'|'||coalesce(column_default,'')||'|'||coalesce(is_identity,'NO')||'|'||coalesce(identity_generation,'')
from information_schema.columns where table_schema='public'
union all
select 'constraint|'||conrelid::regclass::text||'|'||conname||'|'||pg_get_constraintdef(c.oid)
from pg_constraint c join pg_namespace n on n.oid=c.connamespace where n.nspname='public'
union all
select 'index|'||schemaname||'|'||tablename||'|'||indexname||'|'||indexdef from pg_indexes where schemaname='public'
union all
select 'sequence|'||sequence_name||'|'||data_type||'|'||start_value||'|'||minimum_value||'|'||maximum_value||'|'||increment||'|'||cycle_option
from information_schema.sequences where sequence_schema='public'
order by 1"

row_report() { # url -> lines "table|count|sha256"
  local url="$1" t sql
  for t in $(q "$url" "select tablename from pg_tables where schemaname='public' order by 1"); do
    # sha256 per row over its canonical JSON (unambiguous, column names included),
    # then sha256 over the sorted concatenation of those digests. No md5, no
    # separator that could appear inside a value.
    sql="select count(*) || '|' || coalesce(encode(sha256(convert_to(string_agg(h, '' order by h), 'UTF8')), 'hex'), '-') from (select encode(sha256(convert_to(row_to_json(t)::text, 'UTF8')), 'hex') as h from public.\"$t\" t) s"
    printf '%s|' "$t"
    q "$url" "$sql"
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
# Written to files, not process substitution: a failing query must abort the script
# (set -e) instead of comparing two empty streams and reporting a match.
q "$SOURCE" "$schema_sql" > /tmp/restore-schema-source.$$
q "$TARGET" "$schema_sql" > /tmp/restore-schema-target.$$
if [ ! -s /tmp/restore-schema-source.$$ ] || [ ! -s /tmp/restore-schema-target.$$ ]; then
  echo "FAIL: the schema comparison returned nothing, so it proves nothing" >&2
  rm -f /tmp/restore-*.$$
  exit 1
fi
if ! diff /tmp/restore-schema-source.$$ /tmp/restore-schema-target.$$ >/tmp/restore-shape.$$; then
  echo "FAIL: schema definitions differ between source and restored copy (< source, > restored):" >&2
  cat /tmp/restore-shape.$$ >&2
  fail=1
else
  echo "    schema definitions match (tables, columns, types, defaults, indexes, constraints, sequences)"
fi
row_report "$SOURCE" > /tmp/restore-source.$$
if ! diff /tmp/restore-source.$$ /tmp/restore-target.$$ >/tmp/restore-rows.$$; then
  if [ "$STRICT" = "1" ]; then
    echo "FAIL: row data differs (table|count|sha256, < source, > restored):" >&2; cat /tmp/restore-rows.$$ >&2; fail=1
  else
    echo "WARN: row data differs. Expected if the source changed after the dump was taken:"; cat /tmp/restore-rows.$$
  fi
else
  echo "    every table has the same row count and SHA-256 content hash"
fi
missing=$(comm -23 <(cut -d'|' -f1 /tmp/restore-source.$$ | sort) <(cut -d'|' -f1 /tmp/restore-target.$$ | sort))
[ -z "$missing" ] || { echo "FAIL: tables missing after restore: $missing" >&2; fail=1; }
rm -f /tmp/restore-*.$$
if [ "$fail" = "0" ]; then echo "RESULT: RESTORE VERIFIED"; else echo "RESULT: RESTORE FAILED VERIFICATION" >&2; exit 1; fi
