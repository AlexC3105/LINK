#!/bin/sh
# Runs a command against a disposable PostgreSQL cluster in a fresh mktemp directory.
# Exports TEST_DATABASE_URL with a generated password that is never printed.
# The cluster is stopped afterwards. Its directory is left in the system temp folder.
set -eu

PG_BIN="${PG_BIN:-}"
if [ -z "$PG_BIN" ]; then
  PG_BIN=$(dirname "$(command -v initdb 2>/dev/null || echo /opt/homebrew/opt/postgresql@15/bin/initdb)")
fi
[ -x "$PG_BIN/initdb" ] || { echo "initdb not found. Install PostgreSQL 14+ or set PG_BIN." >&2; exit 1; }

umask 077
TMP=$(mktemp -d "${TMPDIR:-/tmp}/link-test-pg.XXXXXX")
PORT="${TEST_PG_PORT:-$(( 55000 + $$ % 900 ))}"
PW=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
printf '%s\n' "$PW" > "$TMP/pw"
"$PG_BIN/initdb" -D "$TMP/data" -U link_test --auth-local=scram-sha-256 --auth-host=scram-sha-256 \
  --pwfile="$TMP/pw" -E UTF8 >/dev/null
"$PG_BIN/pg_ctl" -D "$TMP/data" -l "$TMP/postgres.log" -w \
  -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=" start >/dev/null

cleanup() { "$PG_BIN/pg_ctl" -D "$TMP/data" -w stop -m fast >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

export TEST_DATABASE_URL="postgresql://link_test:$PW@127.0.0.1:$PORT/postgres"
export TEST_PG_BIN="$PG_BIN"
echo "Disposable PostgreSQL on 127.0.0.1:$PORT ($TMP)"
"$@"
