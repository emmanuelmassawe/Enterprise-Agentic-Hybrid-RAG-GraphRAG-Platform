# Architecture and trust boundaries

Target agreed with the owner: **one EC2 host for Python + Neo4j**, existing
Cloudflare resources, Neon, Vercel and Clerk retained. No EC2 deployment has been
performed by this change. Tunnel/Access hostname requires a controlled domain;
`workers.dev` gateway availability does not provision that domain.

```mermaid
flowchart TB
  browser[Browser]
  clerk[Clerk authentication]
  web[Vercel static React console]
  browser --> web
  browser --> clerk
  subgraph cf [Cloudflare]
    gateway[Public gateway Worker]
    api[Private API Worker]
    queues[Queues - ingest jobs and events]
    workflows[Ingestion Workflows]
    r2[(R2 documents and extraction artifacts)]
    kv[(KV flags and cache)]
    models[AI Gateway and provider adapters]
    access[Access and Tunnel edge]
    gateway -->|Service binding and signed context| api
    gateway --> kv
    api --> workflows
    workflows --> queues
    api --> models
    api --> r2
    api --> kv
    api -->|Access service token and tenant JWT| access
  end
  browser -->|HTTPS bearer token| gateway
  browser -->|Presigned upload only| r2
  neon[(Neon Postgres - RLS authoritative records)]
  api -->|Tenant-scoped transactions| neon
  subgraph ec2 [Prepared EC2 Docker network - no published app ports]
    connector[cloudflared outbound connector]
    nginx[nginx exact read-route allowlist]
    graphapi[Python graph-api]
    ingest[Python ingest-worker - no inbound route]
    neo[(Neo4j projection on EBS-backed volume)]
    connector --> nginx
    nginx --> graphapi
    graphapi -->|Bolt internal only| neo
    ingest --> neo
  end
  access ---|Established outbound tunnel| connector
  ingest -->|HTTPS pull and acknowledge| queues
  ingest -->|Completion event REST| workflows
  ingest -->|Fetch and persist artifacts| r2
  ingest -->|app_user transactions with RLS| neon
  ingest --> models
```

## Boundaries

- Neo4j is a **rebuildable projection**, not the source of truth. Never publish
  7474/7687 or put raw chunk text in graph retrieval responses.
- Neon and R2 are authoritative; EC2 lifecycle must not delete them implicitly.
- `infra/ec2/compose.yml` does not publish any host application ports. The EC2
  security group must independently enforce the same boundary.
- Current EC2 nginx exposes health and graph **retrieve only**. Delete, catalog,
  docs and readiness are intentionally inaccessible through that proxy.
- Gateway tenant-wide budget enforcement remains missing; per-run reservations
  must not be mislabelled as a deployed tenant-wide spending cap.
