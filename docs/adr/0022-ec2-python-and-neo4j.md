# ADR-0022: EC2 hosts Python and Neo4j; deployment deferred

## Status

Accepted hosting direction following the owner's explicit choice of EC2 with
existing AWS Free-plan credits, followed by the instruction to finish code and
diagrams **before deployment**. Supersedes ADR-0021's Hugging Face target and
ADR-0004's Oracle-specific placement. No infrastructure has been provisioned by
this ADR and no paid-plan upgrade is authorized.

## Context

Python ingest-worker and graph-api need a compute host. The existing psycopg
and Bolt adapters fit a conventional VM with outbound PostgreSQL/HTTPS and
private Neo4j, whereas Docker Spaces requires transport/lifecycle changes.
AWS credits are not an unlimited or permanent free hosting guarantee. Actual
instance eligibility, region, credit expiry and estimates remain deployment gates.

## Decision

- Prepare one EC2 staging host with Docker Compose, encrypted EBS-backed Neo4j
  volume and no published application ports. Select eligible size/region later;
  8 GiB RAM is a starting planning estimate, not proven production capacity.
- Keep Cloudflare gateway/API/Queues/Workflows/R2/KV, Neon, Vercel and Clerk.
  Do not duplicate them with RDS, S3, SQS, ALB or NAT Gateway by default.
- Connect graph reads through Cloudflare Tunnel + Access + short-lived
  tenant-bound application JWT. Worker remains outbound-pull-only. Domain and
  Access setup are still required; gateway workers.dev is not a Tunnel domain.
- Keep action side effects disabled: EC2 nginx permits graph retrieval, not
  deletion. Durable approval/re-auth/outbox/purge remains separate work.
- Provide a source-only packaging workflow and disposable container CI now;
  actual deployment remains future explicitly approved work.

## Consequences

The VM-oriented adapters need no Spaces transport rewrite. One host is a single
point of failure and contends for CPU/RAM. Restart/recovery and synthetic E2E,
SLO/load, cost and restore drills must be measured later. Do not mark the
project production-ready because a container starts or diagrams render.

References: [EC2 handoff](../../infra/ec2/README.md),
[diagrams](../diagrams/README.md), [status](../project-status.md).
