# ADR-0006: Modular monolith — one Python codebase, two processes

- Status: Accepted — **Locked decision** (agent.md §2)
- Date: 2026-11-29 (records the spec's locked decision)

## Context

The Oracle tier hosts both low-latency graph reads and heavy ingestion
(parse/embed/extract). Mixing them in one process lets a 200-page PDF
starve retrieval; splitting them into separate services multiplies ops
surface for a 2 OCPU VM.

## Decision

1. One codebase (`services/ingest-graph`), one Docker image, two processes:
   - `graph-api` — FastAPI, small memory cap, CPU priority, behind nginx.
   - `ingest-worker` — queue consumer, larger memory cap, no inbound routes.
2. Process separation via compose commands + resource limits
   (`infra/oracle/docker-compose*.yml`), giving backpressure: the worker
   pulls only into free pool slots.
3. No microservices, no service mesh. Modules inside the package
   (`api/`, `pipeline/`, `queue/`, `graph/`) are the seams; a future split
   would promote a module, not rewrite it.
4. Both processes share config, logging, and the Neo4j driver factory.

## Consequences

- Positive: single build/test/deploy pipeline; imports stay typed end-to-end.
- Positive: heavy jobs cannot starve graph-api (separate containers/limits).
- Negative: shared image means a dependency bump redeploys both processes.
- Revisit trigger: worker needs GPU/heavy RAM beyond the VM (§21 P6).
