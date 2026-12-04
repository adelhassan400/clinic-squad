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
# Local only. Both URLs must be postgresql:// URIs for a single host on this
# machine. Multi-host lists, non-local hosts and every connection option except
# sslmode, connect_timeout and application_name are refused before a single
# connection is opened, so a URI cannot look local while pointing elsewhere
# (hostaddr, host, service, options and friends are rejected). libpq environment
# variables that could redirect a connection (PGHOSTADDR, PGHOST, PGSERVICE,
# PGOPTIONS, ...) are cleared for the same reason.
#
# libpq percent-decodes the parts of a URI, so this check decodes before it
# compares: percent-encoding is refused outright in the host and port (it could
# hide a host list or another address), and every query parameter name and value
# is decoded first and then matched against the allowlist and a strict value
# charset. A parameter whose decoded name is not allowed is refused, so
# ?%68ostaddr=8.8.8.8 cannot slip past as an unknown parameter.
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
# libpq reads these even when the URI carries a host, and PGHOSTADDR overrides
# the hostname, so clear them before anything connects.
unset PGHOSTADDR PGHOST PGPORT PGSERVICE PGSERVICEFILE PGOPTIONS PGDATABASE PGUSER \
  PGPASSWORD PGPASSFILE PGSSLMODE PGSSLROOTCERT PGSSLCERT PGSSLKEY PGTARGETSESSIONATTRS \
  PGREQUIRESSL PGGSSENCMODE PGKRBSRVNAME PGCHANNELBINDING PGCONNECT_TIMEOUT PGAPPNAME \
  PGCLIENTENCODING PGTZ PGGEQO

fail_local() { echo "FAIL: $1 $2" >&2; exit 2; }

# Percent-decode a URI component. libpq does this before it reads a host, a port
# or a parameter, and it does not turn "+" into a space.
uri_decode() {
  local s="$1"
  case "$s" in *%*) printf '%b' "${s//%/\\x}" ;; *) printf '%s' "$s" ;; esac
}

check_local() { # name url
  local name="$1" url="$2" rest params p pname pval hostport host
  [ -n "$url" ] || return 0
  case "$url" in
    postgres://*|postgresql://*) ;;
    *) fail_local "$name" "must be a postgresql:// connection URI for a database on this machine." ;;
  esac
  rest="${url#*://}"
  case "$rest" in *'#'*) fail_local "$name" "contains a URI fragment." ;; esac
  params=""
  case "$rest" in *'?'*) params="${rest#*\?}"; rest="${rest%%\?*}" ;; esac
  # The userinfo part may legitimately contain percent-encoding; the host and port
  # may not, because libpq would decode it into a host list or another address.
  case "$rest" in *@*) rest="${rest##*@}" ;; esac
  case "$rest" in */*) hostport="${rest%%/*}" ;; *) hostport="$rest" ;; esac
  case "$hostport" in *%*) fail_local "$name" "has percent-encoding in the host or port, which libpq would decode. Use a plain local host name." ;; esac
  case "$hostport" in
    *,*) fail_local "$name" "lists more than one host. Only a single host on this machine is allowed." ;;
  esac
  case "$hostport" in
    \[*\]*) host="${hostport#\[}"; host="${host%%\]*}" ;;
    \[*) fail_local "$name" "has a malformed IPv6 host." ;;
    *) host="${hostport%%:*}" ;;
  esac
  host="$(printf '%s' "$host" | tr 'A-Z' 'a-z')"
  case "$host" in
    ""|localhost|127.0.0.1|::1) ;;
    *) fail_local "$name" "host \"$host\" is not local. This script only restores into a database on this machine (localhost, 127.0.0.1 or ::1), so it cannot touch a remote or production database." ;;
  esac
  if [ -n "$params" ]; then
    local IFS='&'
    for p in $params; do
      case "$p" in *=*) ;; *) fail_local "$name" "has a malformed connection option \"$p\"." ;; esac
      pname="$(uri_decode "${p%%=*}")"
      pval="$(uri_decode "${p#*=}")"
      case "$pname" in
        sslmode)
          case "$pval" in disable|allow|prefer|require|verify-ca|verify-full) ;; *) fail_local "$name" "has an unexpected sslmode value \"$pval\"." ;; esac ;;
        connect_timeout)
          case "$pval" in ''|*[!0-9]*) fail_local "$name" "has an unexpected connect_timeout value \"$pval\"." ;; esac ;;
        application_name)
          case "$pval" in *[!A-Za-z0-9_.-]*) fail_local "$name" "has an unexpected application_name value." ;; esac ;;
        *)
          fail_local "$name" "uses the connection option \"$pname\", which is not allowed. Only sslmode, connect_timeout and application_name are accepted, so a URI cannot look local while pointing at another address." ;;
      esac
    done
  fi
}

check_local TARGET "$TARGET"
check_local SOURCE "$SOURCE"

q() { "$PSQL" "$1" -X -A -t -v ON_ERROR_STOP=1 -c "$2"; }

# Empty means no user objects at all, not just no tables: a leftover function,
# type, sequence, schema or extension could make the dump fail or land on top of
# something that is already there.
objects_sql="select
 (select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname not in ('pg_catalog','information_schema')
     and n.nspname not like 'pg\\_toast%' and n.nspname not like 'pg\\_temp%')
+(select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname not in ('pg_catalog','information_schema'))
+(select count(*) from pg_type t join pg_namespace n on n.oid=t.typnamespace
   where n.nspname not in ('pg_catalog','information_schema') and t.typtype in ('d','e','c')
     and not exists (select 1 from pg_class c2 where c2.oid = t.typrelid and c2.relkind in ('r','p','v','m','f')))
+(select count(*) from pg_namespace
   where nspname not in ('pg_catalog','information_schema','public') and nspname not like 'pg\\_%')
+(select count(*) from pg_extension where extname <> 'plpgsql')"
existing=$(q "$TARGET" "$objects_sql")
if [ "$existing" != "0" ]; then
  echo "FAIL: target database is not empty ($existing existing objects: tables, views, sequences, functions, types, extra schemas or extensions). Refusing to restore into it." >&2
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
union all
select 'view|'||schemaname||'|'||viewname||'|'||definition from pg_views where schemaname='public'
union all
select 'rls|'||c.relname||'|'||c.relrowsecurity::text||'|'||c.relforcerowsecurity::text
from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p')
union all
select 'policy|'||p.tablename||'|'||p.policyname||'|'||p.permissive||'|'||coalesce(array_to_string(p.roles,'+'),'')||'|'||p.cmd||'|'||coalesce(p.qual,'')||'|'||coalesce(p.with_check,'')
from pg_policies p where p.schemaname='public'
union all
select 'trigger|'||c.relname||'|'||t.tgname||'|'||pg_get_triggerdef(t.oid)
from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and not t.tgisinternal
union all
select 'function|'||p.proname||'|'||pg_get_function_identity_arguments(p.oid)||'|'||pg_get_function_result(p.oid)||'|'||l.lanname||'|'||p.provolatile::text||'|'||p.prosecdef::text||'|'||encode(sha256(convert_to(coalesce(p.prosrc,''),'UTF8')),'hex')
from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_language l on l.oid=p.prolang
where n.nspname='public'
union all
select 'extension|'||extname||'|'||extversion from pg_extension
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
  echo "    schema definitions match (tables, columns, types, defaults, indexes, constraints, sequences, views, RLS, policies, triggers, functions, extensions)"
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
