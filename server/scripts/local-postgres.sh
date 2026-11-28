#!/bin/sh
# Local PostgreSQL cluster for development, stored in server/.local/postgres (git-ignored).
# Listens on 127.0.0.1 over TCP only (no Unix socket, so long paths work).
# The password is generated once and never printed.
# Usage: sh scripts/local-postgres.sh start|stop|status
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR="$ROOT/.local"
DATA="$DIR/postgres"
PORT="${LOCAL_PG_PORT:-54329}"
PG_BIN="${PG_BIN:-}"
if [ -z "$PG_BIN" ]; then
  PG_BIN=$(dirname "$(command -v initdb 2>/dev/null || echo /opt/homebrew/opt/postgresql@15/bin/initdb)")
fi
[ -x "$PG_BIN/initdb" ] || { echo "initdb not found. Install PostgreSQL 14+ or set PG_BIN." >&2; exit 1; }

case "${1:-status}" in
  start)
    umask 077
    mkdir -p "$DIR"
    if [ ! -d "$DATA" ]; then
      PW=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
      printf '%s\n' "$PW" > "$DIR/pg-password"
      "$PG_BIN/initdb" -D "$DATA" -U link --auth-local=scram-sha-256 --auth-host=scram-sha-256 \
        --pwfile="$DIR/pg-password" -E UTF8 >/dev/null
      printf 'postgresql://link:%s@127.0.0.1:%s/link_dev\n' "$PW" "$PORT" > "$DIR/database-url"
    fi
    if ! "$PG_BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
      "$PG_BIN/pg_ctl" -D "$DATA" -l "$DIR/postgres.log" -w \
        -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=" start >/dev/null
    fi
    export PGPASSWORD
    PGPASSWORD=$(cat "$DIR/pg-password")
    if [ -z "$("$PG_BIN/psql" -h 127.0.0.1 -p "$PORT" -U link -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'link_dev'")" ]; then
      "$PG_BIN/createdb" -h 127.0.0.1 -p "$PORT" -U link link_dev
    fi
    echo "PostgreSQL running on 127.0.0.1:$PORT (database link_dev). URL stored in .local/database-url."
    ;;
  stop)
    "$PG_BIN/pg_ctl" -D "$DATA" -w stop >/dev/null && echo "PostgreSQL stopped."
    ;;
  status)
    "$PG_BIN/pg_ctl" -D "$DATA" status || true
    ;;
  *)
    echo "Usage: $0 start|stop|status" >&2
    exit 2
    ;;
esac
