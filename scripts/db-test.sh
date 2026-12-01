#!/usr/bin/env bash
# Apply migrations + run the tenant-isolation acceptance tests (§12.3, §21 P0/P1).
#
# Two modes:
#   1. DATABASE_URL set  -> run against it with a local psql client.
#   2. no DATABASE_URL   -> start a throwaway pgvector container via Docker and
#                           exec psql inside it (no local client needed).
#
# PG_TEST_REUSE=1 keeps the container alive between runs and reuses it if it is
# already running, which is how CI applies the migrations twice to the SAME
# database and proves they (and the seed) are idempotent.
#
# Usage:
#   scripts/db-test.sh            # container mode (CI)
#   DATABASE_URL=postgres://… scripts/db-test.sh
#   PG_TEST_REUSE=1 scripts/db-test.sh && PG_TEST_REUSE=1 scripts/db-test.sh
#   DB_TEST_SKIP_ANN=1 scripts/db-test.sh   # skip the ~2000-row ANN corpus
set -euo pipefail

OWNER_DB="${DATABASE_URL:-}"
CONTAINER="${PG_TEST_CONTAINER:-platform-pg-test}"
IMAGE="${PG_TEST_IMAGE:-pgvector/pgvector:pg17}"
APP_PASSWORD="${APP_DB_PASSWORD:-change-me-in-ci-only}"
REUSE="${PG_TEST_REUSE:-0}"
# Optional loopback-only publication for the multi-session SQL integration suite.
# Default remains private container networking; never publish to 0.0.0.0.
PORT="${PG_TEST_PORT:-}"
if [[ -n "$PORT" ]] && { [[ ! "$PORT" =~ ^[0-9]{4,5}$ ]] || (( 10#$PORT < 1024 || 10#$PORT > 65535 )); }; then
  echo 'db-test: invalid loopback test port' >&2
  exit 1
fi
port_args=()
if [[ -n "$PORT" ]]; then port_args=(-p "127.0.0.1:$PORT:5432"); fi
# The ANN corpus writes ~2000 rows; skip it on a database you do not own.
SKIP_ANN="${DB_TEST_SKIP_ANN:-0}"
MIGRATIONS_DIR="db/migrations"
TESTS_DIR="db/tests"

log() { printf '== db-test: %s\n' "$*"; }

# run_psql <db-url-or-empty> <role> <file>  — role is 'owner' or 'app'
if [[ -n "$OWNER_DB" ]]; then
  command -v psql >/dev/null || { echo "psql client required when DATABASE_URL is set" >&2; exit 1; }
  owner_url="$OWNER_DB"
  app_url="$(python3 - "$OWNER_DB" "$APP_PASSWORD" <<'PY'
import sys, urllib.parse
url = urllib.parse.urlparse(sys.argv[1])
app = url._replace(netloc=f"app_user:{sys.argv[2]}@{url.hostname}" + (f":{url.port}" if url.port else ""))
print(urllib.parse.urlunparse(app))
PY
)"
  run_owner() { psql "$owner_url" -v ON_ERROR_STOP=1 -q "$@"; }
  run_app()   { psql "$app_url"   -v ON_ERROR_STOP=1 -q "$@"; }
  cleanup()   { :; }
else
  command -v docker >/dev/null || { echo "docker required when DATABASE_URL is unset" >&2; exit 1; }
  if [[ "$REUSE" == "1" ]] && docker ps --format '{{.Names}}' | grep -qx "$CONTAINER"; then
    log "reusing the running container $CONTAINER (PG_TEST_REUSE=1)"
  else
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    log "starting $IMAGE as $CONTAINER"
    docker run -d --name "$CONTAINER" "${port_args[@]}" \
      -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=app \
      "$IMAGE" >/dev/null
  fi
  if [[ "$REUSE" == "1" ]]; then
    # Leave it running: the next invocation reuses the same database.
    cleanup() { :; }
  else
    cleanup() { docker rm -f "$CONTAINER" >/dev/null 2>&1 || true; }
  fi
  trap cleanup EXIT
  # Readiness is NOT just `pg_isready`. The official postgres image starts a
  # TEMPORARY server while it runs initdb and CREATE DATABASE, then shuts it down
  # and starts the real one. pg_isready can succeed inside that ~200 ms window
  # (the socket is up and `app` exists) and the very next connection dies with
  # "the database system is shutting down" — that flake cost a CI run. So wait
  # for the readiness line to appear TWICE in the server log (temp + real) AND
  # for an actual query against the target database to succeed.
  ready() { docker exec "$CONTAINER" psql -U postgres -d app -Atc 'SELECT 1' >/dev/null 2>&1; }
  startups() { docker logs "$CONTAINER" 2>&1 | grep -c 'database system is ready to accept connections' || true; }
  for _ in $(seq 1 90); do
    if [[ "$(startups)" -ge 2 ]] && ready; then break; fi
    sleep 1
  done
  if ! ready; then
    echo "db-test: $CONTAINER never became ready" >&2
    docker logs --tail 60 "$CONTAINER" >&2 || true
    exit 1
  fi
  run_owner() { docker exec -i "$CONTAINER" psql -U postgres -d app -v ON_ERROR_STOP=1 -q "$@"; }
  run_app()   { docker exec -i -e PGPASSWORD="$APP_PASSWORD" "$CONTAINER" \
                  psql -U app_user -h 127.0.0.1 -d app -v ON_ERROR_STOP=1 -q "$@"; }
fi

log "applying migrations from $MIGRATIONS_DIR"
for f in "$MIGRATIONS_DIR"/*.sql; do
  [[ -e "$f" ]] || continue
  run_owner -f - < "$f"
done

log "aligning app_user password for this run"
run_owner -c "ALTER ROLE app_user LOGIN PASSWORD '$APP_PASSWORD'"

log "asserting the schema contract the adapters rely on"
run_owner -f - < "$TESTS_DIR/schema_contract.sql"

log "checking staging app_user privilege/membership/ownership safety"
run_owner -f - < "$TESTS_DIR/staging_app_role.sql"

log "seeding two adversarial tenants"
run_owner -f - < "$TESTS_DIR/seed_two_tenants.sql"

log "running RLS leakage tests as app_user"
run_app -f - < "$TESTS_DIR/rls_leakage.sql"

if [[ "$SKIP_ANN" == "1" ]]; then
  log "skipping the filtered-ANN recall measurement (DB_TEST_SKIP_ANN=1)"
else
  # Seeding runs as the owner (which bypasses RLS) and measuring as app_user
  # (NOBYPASSRLS): a superuser would measure an UNFILTERED scan and report a
  # recall production never gets.
  log "building the synthetic filtered-ANN corpus"
  run_owner -f - < "$TESTS_DIR/ann_corpus_drop.sql"
  run_owner -f - < "$TESTS_DIR/ann_corpus.sql"

  # Fixed number of independent graph builds, not retry-until-green. Every
  # build must pass >=0.800 on its own; any failure remains sticky.
  ann_rc=0
  for build in 1 2 3; do
    if [[ "$build" -gt 1 ]]; then
      run_owner -c 'REINDEX INDEX chunks_embedding_hnsw; ANALYZE chunks;'
    fi
    log "measuring filtered ANN recall as app_user (independent HNSW build $build/3)"
    run_app -f - < "$TESTS_DIR/filtered_ann_recall.sql" || ann_rc=$?
  done

  # Always drop it, pass or fail: 2000 leftover chunks would starve the ANN
  # assertion in rls_leakage.sql on the next run against the same database.
  log "dropping the synthetic filtered-ANN corpus"
  run_owner -f - < "$TESTS_DIR/ann_corpus_drop.sql"
  [[ "$ann_rc" -eq 0 ]] || exit "$ann_rc"
fi

log "ALL DB TESTS PASSED"
