#!/usr/bin/env bash
# DESTRUCTIVE fixture runner: dedicated Neon TESTING branch/database ONLY.
# Never enable shell tracing: connection strings and generated passwords are secrets.
set -euo pipefail

if [[ "${NEON_TEST_CONFIRM:-}" != "TESTING_ONLY" ]]; then
  echo 'Neon tests refused: explicit TESTING_ONLY confirmation is required.' >&2
  exit 1
fi
if [[ -z "${DATABASE_URL:-}" ]]; then
  echo 'Missing NEON_TEST_DATABASE_URL environment secret.' >&2
  exit 1
fi

# Accept only an encrypted, direct Neon endpoint, not an arbitrary host or a
# transaction-pooler endpoint (the parallel tests need distinct sessions).
python3 - <<'PY'
import os, sys
from urllib.parse import urlsplit, parse_qs
try:
    url = urlsplit(os.environ['DATABASE_URL'])
    host = url.hostname or ''
    query = parse_qs(url.query)
    valid = (url.scheme in ('postgres', 'postgresql')
             and host.endswith('.neon.tech') and host.startswith('ep-')
             and '-pooler.' not in host and url.username and url.password
             and url.path not in ('', '/') and not url.fragment
             and query.get('sslmode') in (['require'], ['verify-full']))
except Exception:
    valid = False
if not valid:
    print('Invalid test secret: use a direct Neon PostgreSQL URL with TLS required, not the pooled URL.', file=sys.stderr)
    sys.exit(1)
PY

command -v psql >/dev/null || { echo 'PostgreSQL client is required.' >&2; exit 1; }
command -v pnpm >/dev/null || { echo 'pnpm is required.' >&2; exit 1; }

# The application role password is replaced by db-test.sh. Do NOT use a branch
# shared with running apps, production, or other jobs that depend on that role.
export APP_DB_PASSWORD
APP_DB_PASSWORD="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
  echo "::add-mask::$APP_DB_PASSWORD"
fi
export PGCONNECT_TIMEOUT=20
export DB_TEST_SKIP_ANN=1

# Never upload these raw diagnostics: database drivers can include credentials,
# hostnames or SQL values in error messages. Publish only named gate outcomes.
umask 077
log_file="$(mktemp)"
trap 'rm -f "$log_file"' EXIT
run_gate() {
  local label="$1"
  shift
  if "$@" >"$log_file" 2>&1; then
    printf 'PASS: %s\n' "$label"
    if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
      printf -- '- PASS: %s\n' "$label" >> "$GITHUB_STEP_SUMMARY"
    fi
  else
    printf 'FAIL: %s (raw database diagnostics withheld; reproduce locally in a private terminal)\n' "$label" >&2
    if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
      printf -- '- FAIL: %s (diagnostics withheld)\n' "$label" >> "$GITHUB_STEP_SUMMARY"
    fi
    return 1
  fi
}

run_gate 'Migrations, schema contract and tenant RLS' bash scripts/db-test.sh
run_gate 'Same-database migration and fixture rerun' bash scripts/db-test.sh
run_gate 'Neon SQL ownership, lifecycle, retention, concurrency and rollback' pnpm --filter @platform/api exec vitest run --config vitest.neon.config.ts
printf 'Neon testing checks completed. Synthetic fixtures remain on the testing database.\n'
