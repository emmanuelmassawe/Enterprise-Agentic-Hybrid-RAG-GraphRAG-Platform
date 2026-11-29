#!/usr/bin/env bash
# Tenant-lint (agent.md §12.3 rule 2): every .cypher file must reference
# $tenant_id. Schema/DDL files (graph/schema.cypher) are exempt — they
# define constraints, not tenant queries.
set -euo pipefail

fail=0
shopt -s globstar nullglob
for f in graph/**/*.cypher; do
  case "$f" in
    graph/schema.cypher) continue ;;
  esac
  if ! grep -q 'tenant_id' "$f"; then
    echo "FAIL: $f does not anchor on \$tenant_id" >&2
    fail=1
  fi
  # Crude interpolation check: Cypher params are $name, not ${...} or concat.
  if grep -Eq '"\s*\+|\+\s*"' "$f"; then
    echo "FAIL: $f appears to concatenate strings into Cypher" >&2
    fail=1
  fi
done

if [[ $fail -eq 0 ]]; then
  echo "cypher-tenant-lint: OK"
fi
exit $fail
