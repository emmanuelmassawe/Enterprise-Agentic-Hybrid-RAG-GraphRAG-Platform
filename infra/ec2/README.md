# EC2 staging handoff — prepared offline, not deployed

The chosen target is one EC2 host for Python graph-api, Python ingest-worker
and Neo4j. Cloudflare Workers/Queues/Workflows/R2/KV, Neon, Clerk and Vercel
remain where they are. Supersedes the Oracle and temporary Hugging Face target.

**Do not execute this runbook yet.** The owner deferred deployment. Commands
below are operator instructions for a later approved rollout, not actions this
change has performed. No AWS resource, subscription, billing plan or paid model
run is authorized by packaging this source.

## What is provided

- `compose.yml`: no published application ports; internal Neo4j network,
  bounded memory/logs, hardened Python/proxy/connector, persistent graph volumes.
- `nginx.conf`: `/healthz` GET and `/internal/graph/retrieve` POST only. All other
  paths, including deletion and operational endpoints, are denied. Cloudflare
  Access and application JWT remain mandatory for graph retrieval in staging.
- `.env.example`: runtime key **names only**, never actual credentials.
- `.github/workflows/ec2-package.yml`: manually build/test disposable containers
  and upload a source-only archive. **It does not deploy or start a consumer.**
- `scripts/ec2-offline-check.sh`: image startup, Compose shape, no app ports,
  route allowlist, missing-auth rejection and unconfigured-readiness checks.

## Before approving a host

1. Confirm EC2 instance types allowed by the actual AWS Free plan and region.
   Aim initially for 8 GiB RAM, 2–4 vCPU and about 80 GB EBS. This is a staging
   starting point, not capacity/SLO evidence or a guarantee the plan allows it.
2. Check credit expiry and services covered. Inspect EC2, CPU-credit mode,
   EBS, public IPv4, snapshots and transfer estimates; budget alerts do not stop
   spending. Do not create NAT Gateway, ALB, RDS, S3 or SQS for this architecture.
3. Require IMDSv2, encrypted EBS, restricted admin access and least-privilege
   instance role if used. No inbound 80/443/7474/7687/8000 is required by Tunnel.
   Prefer managed admin access; if SSH is used, restrict to the operator IP/key.
4. Choose a controlled DNS hostname for Tunnel + Access service-token policy.
   The initial gateway `workers.dev` hostname alone does **not** supply a domain
   for this origin. Domain/Access setup is a deployment prerequisite, not hidden.
5. Review exact image digests for Neo4j 5 Community, unprivileged nginx and
   cloudflared; `.env.example` intentionally contains no deployable defaults.
   CI uses mutable public tags for a disposable compatibility check only.

## Later approved deployment procedure

Use Actions artifacts on the server, not a developer laptop. AWS access must be
configured in a protected environment when an actual deployment workflow is
added; this source-package workflow needs no AWS credentials and grants no OIDC
permission. Do not paste credentials into chat.

1. Verify the artifact's revision and every `release-manifest.json` SHA-256 entry.
   This is an integrity manifest, not a signature or supply-chain attestation.
2. Install reviewed Docker Engine + Compose on the approved host. Extract source
   into a versioned release directory. Keep a separate stable project/volume
   name (`platform-ec2`) across releases; do not create an empty graph by accident.
3. Place `infra/ec2/.env` outside version control, mode 600. Use strong secrets,
   quote values correctly for Compose, and never print resolved `compose config`
   into Actions logs. A dedicated least-privilege Cloudflare token needs queue
   pull/ack and Workflow event permission; R2 credentials are bucket-scoped.
4. `DATABASE_URL` must be the new approved Neon branch, TLS-enabled and
   `app_user` (NOBYPASSRLS), not owner/admin. Both Python and Workers must agree
   on embedding model/space/dimensions from policies and the provisioned tenant.
   `EMBED_DIMS` is not permission to change `policies/ingestion.yaml` or re-use an
   incompatible embedding space. Provider data-tier approval is separate from
   AWS or Workers account billing.
5. Compose requires interpolation values even for inactive profiles. This
   fail-fast check is intentional. All secrets remain runtime-only and do not
   enter Docker build context (`.dockerignore` uses default deny).

Operator command outline, **for later approval only**:

```sh
cd infra/ec2
# After all runtime settings and reviewed image digests are supplied:
docker compose --env-file .env build graph-api ingest-worker
docker compose --env-file .env up -d neo4j
# Indexes/constraints must be applied explicitly; starting Neo4j is not enough.
docker compose --env-file .env --profile maintenance run --rm graph-schema
docker compose --env-file .env up -d graph-api nginx
# Verify local container readiness and unauthorized-call rejection first.
# Configure Tunnel origin http://nginx:8080 with Access on the hostname.
docker compose --env-file .env --profile edge up -d cloudflared
# Only after explicit provider/spend approval and a synthetic queued job:
docker compose --env-file .env --profile ingestion up -d ingest-worker
```

`/healthz` is liveness only. `/readyz` is internal and fails 503 without a usable
async Neo4j read/catalog. Neither proves ingestion, index completeness, EBS
persistence, correct Access policy or live quality. nginx must be reloaded or
recreated after changing graph-api container IP during an update.

## Resources and shutdown

Memory limits total about 6.4 GiB; leave the remainder for the OS/Docker. CPU
limits are individual ceilings, not a promise of simultaneous capacity. Reduce
policy concurrency only after tests if RAM/CPU pressure is observed; do not
silently drop guards or metering. Single-host contention must be load-tested.

Worker shutdown has 90 seconds grace; a longer running job may be killed and
must recover via persisted leases/checkpoints and queue redelivery. Never
assume graceful shutdown guarantees no duplicate delivery or provider charge.
Stop **ingestion first** before maintenance. `docker compose stop ingest-worker`
preserves data. **Never use `down -v` on an environment holding graph data.**

## Backup / restore and rollback (drill still pending)

- Neon and R2 remain authoritative. Confirm Neon recovery retention and R2
  versioning/retention, then test a coordinated recovery point. EBS snapshots
  alone cannot restore Neon/R2 or reconcile in-flight usage.
- Neo4j Community backup: stop ingestion, quiesce graph reads/stop Neo4j, create
  a supported consistent offline dump using the matching Neo4j version, checksum
  and encrypt it off-host. Do not copy a live `/data` directory as a valid backup.
- Restore into an isolated environment first with no production queue/provider
  credentials. Apply matching schema; validate counts, tenant-scoped closed
  queries and synthetic retrieval. Alternatively replay approved R2 extraction
  artifacts via the existing rebuild job; that operation makes no LLM calls.
- Resume only after reviewing provenance, ACLs, version/hash checks, graph state,
  usage and pending leases. Record measured RPO/RTO; do not invent successful
  restore numbers. For code rollback use the previous compatible release/image;
  never automatically reverse database migrations or erase pending work.

## Known release blockers

Durable approval/reauth/Workflow/outbox actions and tenant-wide budget DO are not
implemented. Current gateway still has `allowAllBudget()`. Send/delete are not
exposed by this EC2 proxy. See [project status](../../docs/project-status.md) and
[diagrams](../../docs/diagrams/README.md) before any production decision.
