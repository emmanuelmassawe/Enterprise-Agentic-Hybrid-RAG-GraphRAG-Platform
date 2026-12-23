# ADR-0021: Hugging Face Spaces replaces Oracle as the hosting target

## Status

**Superseded by [ADR-0022](0022-ec2-python-and-neo4j.md): EC2 is now the target.**

Hosting direction accepted by the owner. Migration implementation and live
acceptance **pending**. Supersedes ADR-0004's Oracle-only hosting requirement;
other security, tenant-isolation and accounting requirements remain unchanged.
No paid plan, hardware, persistent volume or deployment is authorized by this ADR.

## Context

The owner paused Oracle setup, then explicitly requested switching to Hugging
Face Spaces. The existing Python image, Compose, psycopg repository and Neo4j
Bolt adapter were designed for a VM, not Spaces. Moving the same image or merely
changing a URL does not establish a working migration.

## Decision

- Hugging Face **Docker Spaces** is the new target for Python compute.
- Vercel frontend, Cloudflare gateway/API/Queues/Workflows, Neon and R2 remain.
- Keep Oracle infrastructure as historical/rollback reference, not deployment
  instructions for the active target. Do not create/delete Oracle resources.
- Preserve the service JWT and tenant-bound graph contract. HF visibility/auth
  is an additional perimeter, not a substitute for application authorization.
- Keep deployment through an explicitly invoked GitHub Actions workflow once a
  working transport and target configuration are implemented and tested.
- Do not export application secrets into Space source files, build arguments or
  public variables. Store runtime secrets in the target's secret settings.

## Blocking compatibility work

1. Spaces documentation restricts outbound traffic to ports 80, 443 and 8080.
   Current `NeonIngestRepository` uses psycopg/PostgreSQL (normally 5432), and
   `Neo4jGraphStore` uses Bolt (normally 7687). Neither works unchanged against
   normal external endpoints. A tested HTTPS/WSS-compatible adapter or narrowly
   authenticated bridge preserving transactions/RLS is required. Do not expose
   an arbitrary-SQL/Cypher proxy or assume changing the port changes the protocol.
2. Local container storage is ephemeral. Neon/R2 remain authoritative; Neo4j
   placement and projection rebuild/readiness must be designed explicitly.
   A bucket mount is not assumed to provide a safe database filesystem.
3. Basic/free hardware may sleep. Background queue polling does not establish an
   always-on consumer. Interrupted work needs existing lease/checkpoint/retry
   semantics validated; no artificial keep-awake loop or guaranteed SLO claim.
4. Check Docker-compute eligibility and any subscription/storage cost in the
   user's account. Do not promise a universally free service or upgrade billing.
5. Docker defaults use app port 7860 and UID 1000. Prepare a dedicated image and
   lifecycle handling, rather than copying VM Compose into a Space. A successful
   health page alone must not be labelled ingestion or graph readiness.

No runnable Spaces deployment is delivered by this decision document. The
current Python worker remains VM-oriented until the compatibility work is done.

## References

Official documentation source reviewed through GitHub:

- https://github.com/huggingface/hub-docs/blob/main/docs/hub/spaces-overview.md
  (networking, hardware/eligibility, visibility and lifecycle)
- https://github.com/huggingface/hub-docs/blob/main/docs/hub/spaces-sdks-docker.md
  (app port, UID, secrets and ephemeral storage)

These are platform constraints, not live connectivity evidence for this project.
