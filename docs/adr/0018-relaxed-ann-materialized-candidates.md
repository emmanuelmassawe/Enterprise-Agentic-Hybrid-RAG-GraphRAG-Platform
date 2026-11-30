# ADR-0018 — Materialize and re-sort bounded relaxed ANN candidates

Status: Accepted. Complements/corrects ADR-0016; does not remove the recall gate.

## Evidence and limits

PR #8 CI [46366548366](https://github.com/emmanuelmassawe/Enterprise-Agentic-Hybrid-RAG-GraphRAG-Platform/actions/runs/46366548366)
failed the real pgvector 0.8.7 gate: recall@10 **0.760**, required **0.800**,
with all ten slots filled. Default memory and production memory ×8 both measured
0.760; increasing scan memory alone did not repair this observation.

The direct `ORDER BY embedding <=> query LIMIT k` query assumed globally sorted
results, despite `hnsw.iterative_scan = relaxed_order`. That assumption in
ADR-0016 was wrong. The [pgvector documentation](https://github.com/pgvector/pgvector#iterative-index-scans)
explicitly calls for a materialized CTE and outer distance sort; `distance + 0`
is needed on PostgreSQL 17+. Sorting only the first k cannot recover a nearer
candidate discarded by an early LIMIT.

During local investigation, several embedded PostgreSQL/pgvector randomized
REINDEX builds did **not** reproduce the CI failure (initial raw controls all
scored 1.000). On a later paired build, raw LIMIT-k measured **0.820 with three
distance inversions**; the bounded, re-sorted query on the **same index** measured
**1.000**. This demonstrates the ordering defect and a measured improvement,
not proof that it is the sole cause of CI's 0.760. HNSW remains approximate;
embedded PostgreSQL is not a substitute for the real database CI gate.

## Decision

- Keep transaction-local iterative relaxed scans and scan-memory multiplier 8.
- Add required validated policy `retrieval.annCandidateMultiplier: 4` (integer
  1–8); inject it into chunk retrieval **and** semantic entity linking.
- Request at most `k * multiplier` filtered candidates in the index-ordered
  inner query. The shared helper validates integer `k` in 1–1000 before I/O,
  so the inner pool is bounded to 8000 rows, not an unbounded exact fallback.
- Materialize the candidates and sort by `distance + 0, id`, then take final k.
  Keep the raw distance operator as the sole inner ORDER BY so HNSW can serve
  it. Convert distance to `1 - distance` only when returning scores.
- Keep tenant/current ACL, active/deleted, quarantine, and optional document-id
  restrictions **inside** the chunk candidate query. Entity scope remains
  tenant-local as before; graph chunk hydration still enforces document ACL.
- Apply the same query structure to the SQL recall test. Preserve threshold
  **>=0.800**, full LIMIT, index-plan, memory comparison, and cross-tenant checks.
  Record raw relaxed LIMIT-k recall and ordering inversions as a control on the
  same index. Assert corrected distance ordering for every query.
- CI executes a fixed **three independent HNSW builds**, requiring each to pass;
  a failure is sticky even if another build passes. This is not retry-until-green.
- A deterministic embedded SQL regression supplies deliberately unordered rows
  to the actual shared helper; it catches early-LIMIT and missing-sort bugs
  without depending on random HNSW levels. Adapter tests execute real SQL under
  app_user and pin pool size, tenant/ACL/document/quarantine behaviour and entity
  semantics. Unit tests pin required policy bounds and SQL gate synchronization.

## Consequences

Sorting is over a bounded pool, not the full tenant. More candidates cost scan
work and memory; production latency/recall tuning on a representative corpus is
still required. This patch does not claim measured deployment p95 or full
Phase-3 completion. The real database gate, not local success alone, determines
whether PR #8's database blocker is cleared.
