# Delivery and recovery lifecycle

```mermaid
flowchart TD
  change[Branch changes] --> ci[GitHub CI - lint, types, tests and contract gates]
  ci --> image[Disposable Python container and nginx allowlist checks]
  image --> archive[Manual source package artifact with SHA256 manifest]
  archive -.-> approval[DEFERRED explicit deployment and spend approval]
  approval -.-> host[EC2 plus encrypted EBS and reviewed security group]
  host -.-> schema[Neo4j schema maintenance step]
  schema -.-> graphNode[Graph API readiness - not just liveness]
  graphNode -.-> edge[Access protected Tunnel and exact proxy routes]
  edge -.-> ingest[Explicit enable ingestion profile]
  ingest -.-> acceptance[Synthetic E2E, kill recovery, quality and costs]
  acceptance -.-> release[Reviewed acceptance report before production]
```

```mermaid
flowchart LR
  incident[Incident or failed release] --> pause[Pause new ingestion and preserve evidence]
  pause --> classify[Identify compute, graph or authoritative data damage]
  classify -->|Compute only| image[Restore prior compatible image and config]
  classify -->|Graph only| graphNode[Restore consistent dump or rebuild from R2 artifacts]
  classify -->|Neon or R2| authority[Coordinated restore with object versions and DB recovery point]
  image --> verify[Validate tenant isolation, provenance and synthetic retrieval]
  graphNode --> verify
  authority --> verify
  verify --> resume[Explicit operator approval to resume queues]
```

Recovery diagrams are a **runbook plan**, not proof that restore drills passed.
Do not run `compose down -v`, delete EBS or replay paid jobs during diagnosis.
A single EC2 host is a single point of failure; no HA or production SLO claim.
