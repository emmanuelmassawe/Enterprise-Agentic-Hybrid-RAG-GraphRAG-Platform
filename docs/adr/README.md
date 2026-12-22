# Architecture Decision Records

Numbering follows agent.md (v1.3): ADR-0004…0009 are referenced by name in
the spec and are reserved for those decisions. New decisions get the next
free number. Format: MADR-lite (Context / Decision / Consequences).

| ADR | Title | Status |
| --- | --- | --- |
| [0001](0001-auth-provider-clerk.md) | Auth provider: Clerk behind AuthProvider port | Accepted (default; §22 blocking #1 — owner may reverse) |
| [0002](0002-python-runtime-versions.md) | Python runtime: code targets 3.11+, images ship 3.12 | Accepted |
| [0003](0003-contracts-first-openapi.md) | Contracts-first: Zod schemas generate OpenAPI | Accepted |
| [0004](0004-single-oracle-vm.md) | Single Oracle VM, no L7 load balancer in v1 | Superseded by ADR-0022 (EC2 target) |
| [0005](0005-bm25-inside-neon.md) | BM25 inside Neon via LexicalIndex port | Proposed — spike in Phase 1 |
| [0006](0006-modular-monolith-two-processes.md) | Modular monolith: one Python codebase, two processes | Accepted (Locked, §2) |
| [0007](0007-cloudflare-queues-workflows.md) | Cloudflare Queues + Workflows for orchestration | Accepted (Locked, §2) |
| [0008](0008-queues-delivery-spike.md) | Queues delivery-mode spike (pull consumer semantics) | Proposed — spike in Phase 1 |
| [0009](0009-vercel-direct-to-gateway.md) | Vercel static console calls gateway directly | Accepted (Locked, §2) |
| [0010](0010-neon-kysely-websocket-pool-dialect.md) | Neon from Workers: hand-written Kysely dialect over the WebSocket pool | Accepted |
| [0011](0011-gemini-model-ids-and-price-verification.md) | Gemini model ids in config; prices only after page verification | Accepted |
| [0012](0012-webhook-transport-now-handlers-in-phase-4.md) | Webhook transport in Phase 1; handlers + system role in Phase 4 | Accepted |
| [0013](0013-pdf-parsing-without-the-ml-layout-engine.md) | PDF parsing via pymupdf4llm text path, ML layout engine disabled | Accepted |
| [0014](0014-retrieval-filters-in-the-cache-key.md) | Retrieval filters are part of the retrieval-ids cache key | Accepted |
| [0015](0015-eval-metrics-in-core-runner-deferred.md) | Eval metrics are pure core; the retrieval runner waits for a live corpus | Accepted |
| [0016](0016-filtered-ann-iterative-scan-and-memory-budget.md) | Filtered ANN runs under `iterative_scan = relaxed_order` plus a scan-memory budget | Accepted |
| [0017](0017-graph-projection-after-searchable.md) | The graph is written after `searchable`, replayed from `extraction.jsonl`, and never blocks search | Accepted |
| [0018](0018-relaxed-ann-materialized-candidates.md) | Materialize and re-sort a bounded relaxed ANN candidate pool before top-k | Accepted |
| [0019](0019-conversation-memory-and-verified-streaming.md) | Provenance-preserving conversation memory and verified-output streaming | Accepted implementation; live acceptance pending |
| [0020](0020-budgeted-embedding-overlap-and-safe-degradation.md) | Budgeted route/query-embedding overlap and safe degradation endpoints | Accepted implementation; live acceptance pending |
| [0021](0021-hugging-face-spaces-hosting-target.md) | Hugging Face Spaces replaces Oracle as hosting target | Superseded by ADR-0022 |
| [0022](0022-ec2-python-and-neo4j.md) | EC2 hosts Python and Neo4j; deployment deferred | Accepted target; live acceptance pending |
