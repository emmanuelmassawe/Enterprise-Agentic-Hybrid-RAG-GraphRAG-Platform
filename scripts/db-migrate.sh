#!/usr/bin/env bash
# Apply db/migrations/*.sql in order to $DATABASE_URL (dbmate-compatible set).
# CI runs this against a Neon BRANCH first, then promotes (§20.3). Never run
# this against prod from a laptop.
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
MIGRATIONS_DIR="${1:-db/migrations}"

for f in "$MIGRATIONS_DIR"/*.sql; do
  [[ -e "$f" ]] || continue
  echo "== applying $f"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$f"
done
echo "== migrations applied"
