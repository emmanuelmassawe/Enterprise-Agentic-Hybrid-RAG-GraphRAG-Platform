# Ingestion and graph projection

Implemented orchestration; **live EC2 end-to-end acceptance pending**.

```mermaid
sequenceDiagram
  actor User
  participant API as Private API Worker
  participant R2 as R2 object store
  participant WF as Ingestion Workflow
  participant Q as ingest-jobs queue
  participant PY as Python worker on EC2
  participant DB as Neon app_user with RLS
  participant AI as AI Gateway provider
  participant G as Neo4j projection
  User->>API: Request upload for provisioned tenant
  API->>DB: Validate tenant user, ownership and embedding space
  API-->>User: Presigned upload details
  User->>R2: Upload document
  User->>API: Complete upload
  API->>DB: Persist version/job and idempotency state
  API->>WF: Start deterministic ingestion instance
  WF->>Q: Enqueue job reference, not document body
  WF->>WF: Durable wait for ingest-done
  PY->>Q: Pull only when concurrency slots available
  PY->>DB: Claim lease and read version/checkpoints
  PY->>R2: Fetch authorized version
  PY->>PY: Parse, chunk, scan and quarantine checks
  PY->>AI: Bounded embedding calls with accounting
  PY->>DB: Persist chunks, vectors, usage and checkpoints
  PY->>DB: Mark searchable
  opt Graph projection stages enabled
    PY->>AI: Bounded extraction and resolution
    PY->>R2: Persist extraction.jsonl
    PY->>G: Tenant-anchored closed write catalog
    PY->>DB: Record graph completion or graph_pending
  end
  PY->>DB: Persist terminal job state
  PY->>WF: Send ingest-done over outbound HTTPS
  PY->>Q: Acknowledge handled message
  WF->>DB: Finalize using authoritative job state
  alt Completion event lost or wait expires
    WF->>DB: Bounded timeout-path state check
  end
```

Queue delivery is at least once, **not exactly once**. Claims/checkpoints and
idempotent writes handle redelivery; a kill/restart acceptance run is still
required. Graph failure must not revoke searchable vector/text results. A graph
rebuild replays stored artifacts with no new model calls; authorization and
operational approval remain required before running that maintenance job.
