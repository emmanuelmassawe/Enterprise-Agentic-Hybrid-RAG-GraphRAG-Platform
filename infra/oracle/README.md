# Historical Oracle deployment (not the active target)

Use [EC2 handoff](../ec2/README.md) and [ADR-0022](../../docs/adr/0022-ec2-python-and-neo4j.md).
Do not follow this bootstrap for the current project. The material below is
retained as historical reference.

Single VM: arm64 (Ampere A1, 2 OCPU / 12 GB). Everything here runs in
Docker; Neo4j Community is self-hosted (§2 Locked decision).

Topology (§4.3):

```
Internet → Cloudflare Tunnel (cloudflared) → nginx (443) → graph-api (8000)
Neo4j (7687/7474) — Docker network ONLY, never exposed
ingest-worker — outbound HTTPS only (Cloudflare Queues pull), no inbound
```

## Files

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Local/dev: graph-api, ingest-worker, neo4j (nginx/cloudflared optional) |
| `docker-compose.prod.yml` | Prod: + nginx, cloudflared, log rotation, memory limits |
| `nginx.conf` | Proxies ONLY `/internal/graph/*` and `/healthz` to graph-api (§5.4) |
| `.env.example` | Template for VM environment (copy to `.env`, never commit) |

## Bootstrap

```sh
./scripts/bootstrap-oracle.sh        # from repo root: installs Docker, firewall, swap
cd infra/oracle && cp .env.example .env   # fill secrets (NEO4J_PASSWORD, etc.)
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

## Hardening checklist (§12.5, §20)

- [ ] Oracle security list: only 22 (SSH, key-only) + 443 (cloudflared) inbound
- [ ] Neo4j ports NOT in the security list (Docker-internal only)
- [ ] `cloudflared` runs as a Tunnel connector with an Access policy on the
      hostname — no public DNS record pointing at the VM
- [ ] nginx `client_max_body_size 1m` (uploads never touch Oracle, §11.3)
- [ ] Neo4j volume on block storage with nightly `neo4j-admin dump` backups
- [ ] All secrets via `.env` (mode 600) — never in compose files or git
