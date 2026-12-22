#!/usr/bin/env bash
# Disposable Docker checks only. NO AWS, secrets, model calls or ingestion.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v docker >/dev/null
export RELEASE_TAG=offline-ci NEO4J_IMAGE=neo4j:5-community
export NGINX_IMAGE=nginxinc/nginx-unprivileged:stable-alpine
export CLOUDFLARED_IMAGE=cloudflare/cloudflared:latest
# These are intentionally fake interpolation values; Compose config is never logged.
export NEO4J_PASSWORD=synthetic-test-only-password INTERNAL_JWT_SECRET=synthetic-internal-secret
export CF_ACCESS_CLIENT_ID=synthetic CF_ACCESS_CLIENT_SECRET=synthetic TUNNEL_TOKEN=synthetic
export LLM_TIER=free DATABASE_URL=postgresql://app_user:synthetic@localhost/test
export CF_ACCOUNT_ID=synthetic QUEUE_API_TOKEN=synthetic QUEUE_INGEST_ID=synthetic
export AI_GATEWAY_BASE_URL=https://example.invalid GEMINI_API_KEY=synthetic
export EMBED_MODEL=synthetic MODEL_EXTRACT=synthetic
export R2_ACCOUNT_ID=synthetic R2_ACCESS_KEY_ID=synthetic R2_SECRET_ACCESS_KEY=synthetic R2_BUCKET=synthetic
config=$(mktemp)
network="platform-offline-$$"
api="platform-graph-offline-$$"
proxy="platform-nginx-offline-$$"
cleanup() {
  docker rm -f "$proxy" "$api" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -f "$config"
}
trap cleanup EXIT
docker compose -f infra/ec2/compose.yml --profile edge --profile ingestion --profile maintenance config --format json > "$config"
python3 - "$config" <<'PY'
import json, sys
config = json.load(open(sys.argv[1]))
services = config['services']
assert len(services) == 6
assert all(not s.get('ports') and not s.get('privileged') for s in services.values())
assert config['networks']['data']['internal'] is True
assert services['ingest-worker']['profiles'] == ['ingestion']
assert services['cloudflared']['profiles'] == ['edge']
assert services['graph-schema']['profiles'] == ['maintenance']
assert services['graph-api']['environment']['ENVIRONMENT'] == 'staging'
assert 'TUNNEL_TOKEN' not in services['ingest-worker']['environment']
assert 'DATABASE_URL' not in services['graph-api']['environment']
assert sum(s.get('mem_limit', 0) for s in services.values()) < 7 * 1024**3
PY
docker build -t platform-ingest-graph:offline-ci -f services/ingest-graph/Dockerfile .
docker network create "$network" >/dev/null
docker run -d --name "$api" --network "$network" --network-alias graph-api \
  -e ENVIRONMENT=staging --read-only --tmpfs /tmp:size=64m \
  --cap-drop ALL --security-opt no-new-privileges \
  --health-cmd="python -c \"import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz')\"" \
  --health-interval=1s --health-start-period=2s --health-retries=30 \
  platform-ingest-graph:offline-ci >/dev/null
# Bounded wait is for disposable CI health, not a deployed service.
for attempt in $(seq 1 40); do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$api")
  [ "$status" = healthy ] && break
  [ "$status" != unhealthy ] || { echo 'graph API failed CI liveness'; exit 1; }
  sleep 1
done
[ "$status" = healthy ]
docker run --rm --network "$network" --entrypoint nginx \
  -v "$PWD/infra/ec2/nginx.conf:/etc/nginx/nginx.conf:ro" "$NGINX_IMAGE" -t
docker run -d --name "$proxy" --network "$network" --network-alias proxy \
  --read-only --tmpfs /tmp:size=32m --cap-drop ALL --security-opt no-new-privileges \
  --entrypoint nginx -v "$PWD/infra/ec2/nginx.conf:/etc/nginx/nginx.conf:ro" \
  "$NGINX_IMAGE" -g 'daemon off;' >/dev/null
docker exec -i "$api" python - <<'PY'
import time, urllib.error, urllib.request
# Retry only connection startup, not failed assertions or authorization results.
for i in range(30):
    try:
        urllib.request.urlopen('http://proxy:8080/healthz', timeout=2).close()
        break
    except urllib.error.URLError:
        if i == 29: raise
        time.sleep(0.2)
def status(path, method='GET'):
    try:
        with urllib.request.urlopen(urllib.request.Request('http://proxy:8080'+path, method=method), timeout=3) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
assert status('/healthz') == 200
for path in ['/readyz','/catalog','/docs','/','/internal/graph/delete','/internal/graph/other']:
    assert status(path) == 404, path
assert status('/internal/graph/retrieve', 'POST') == 403 # Missing Access/bearer, not a graph call.
assert status('/internal/graph/retrieve', 'GET') == 403
assert status('/healthz', 'POST') == 403
# Internal readiness must fail without Neo4j, even though liveness is 200.
try:
    urllib.request.urlopen('http://127.0.0.1:8000/readyz', timeout=3)
    raise AssertionError('unconfigured readiness returned success')
except urllib.error.HTTPError as e:
    assert e.code == 503
PY
echo 'EC2 offline Docker/proxy checks PASS; no resources deployed'
