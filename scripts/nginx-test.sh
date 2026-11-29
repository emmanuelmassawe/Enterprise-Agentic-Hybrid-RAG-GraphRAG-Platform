#!/usr/bin/env bash
# Validate infra/oracle/nginx.conf (agent.md §5.4): nginx -t inside Docker
# if available, else a static syntax sanity pass so CI works without Docker.
set -euo pipefail

CONF=infra/oracle/nginx.conf

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  mkdir -p /tmp/nginx-test/certs
  # Self-signed dummy cert so `nginx -t` can parse the ssl server block.
  if command -v openssl >/dev/null 2>&1; then
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
      -keyout /tmp/nginx-test/certs/internal.example.com.key \
      -out /tmp/nginx-test/certs/internal.example.com.pem \
      -subj "/CN=internal.example.com" 2>/dev/null
  else
    touch /tmp/nginx-test/certs/internal.example.com.key \
          /tmp/nginx-test/certs/internal.example.com.pem
  fi
  # --add-host: nginx -t resolves `upstream graph_api { server graph-api:8000; }`
  # at parse time; the compose-network hostname doesn't exist in a bare container.
  docker run --rm \
    --add-host graph-api:127.0.0.1 \
    -v "$PWD/$CONF:/etc/nginx/nginx.conf:ro" \
    -v /tmp/nginx-test/certs:/etc/nginx/certs:ro \
    nginx:1.27-alpine nginx -t -c /etc/nginx/nginx.conf
  echo "nginx-test: OK (docker)"
  exit 0
fi

echo "nginx-test: docker unavailable — static checks only"
grep -q 'client_max_body_size 1m' "$CONF" || { echo "FAIL: client_max_body_size must be 1m (§11.3)" >&2; exit 1; }
grep -q 'location /internal/graph/' "$CONF" || { echo "FAIL: missing /internal/graph/ location" >&2; exit 1; }
grep -q 'location = /healthz' "$CONF" || { echo "FAIL: missing /healthz location" >&2; exit 1; }
grep -q 'return 404' "$CONF" || { echo "FAIL: default location must 404 (§5.4)" >&2; exit 1; }
! grep -qE 'listen\s+80\b' "$CONF" || { echo "FAIL: plaintext :80 listener not allowed" >&2; exit 1; }
echo "nginx-test: OK (static)"
