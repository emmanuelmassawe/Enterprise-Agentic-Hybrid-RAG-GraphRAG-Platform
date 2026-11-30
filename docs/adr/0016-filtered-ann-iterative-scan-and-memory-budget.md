# ADR-0016: Filtered ANN runs under `iterative_scan = relaxed_order` plus a scan-memory budget

- Status: Accepted
- Date: 2026-11-29
- Relates to: agent.md §6.1 (vector index, "pgvector >= 0.8", `hnsw.iterative_scan`), §8.1 (vector channel), §16.3 (filtered-ANN recall in the eval suite), §13 multitenancy; ADR-0005 (BM25 inside Neon, still Proposed), ADR-0010 (Neon via Kysely), ADR-0014 (retrieval filters in the cache key); `db/tests/{ann_corpus,filtered_ann_recall}.sql`, `apps/api/src/adapters/neon/stores/retrieval.ts`

## Context

§6.1 stores chunk embeddings as `halfvec(768)` under one shared HNSW index
(`chunks_embedding_hnsw`, m=16, ef_construction=64) and pins "pgvector >= 0.8".
Every retrieval query is **filtered**: tenant id, `is_active`, quarantine flag,
deleted documents, and an ACL `EXISTS` subquery are all applied inside the SQL
(§8.1, §13, ADR-0014). pgvector applies those predicates **after** the index
scan, not during it. With the default `hnsw.ef_search = 40`, the scan hands the
executor its 40 nearest candidates and the filter then discards the ones from
other tenants — so a tenant owning ~10% of a shared corpus can get a `LIMIT 10`
back **empty** even though ten of its own chunks are in the index. pgvector 0.8
added `hnsw.iterative_scan` precisely for this: `relaxed_order` keeps walking the
graph, resuming from the candidates it discarded, until the LIMIT is filled.

§16.3 lists "filtered-ANN recall with `hnsw.iterative_scan`" as a CI gate. This
branch has no Neon project, so the gate runs against a real `pgvector/pgvector:pg17`
container in the `db` CI job over a synthetic two-tenant corpus
(`db/tests/ann_corpus.sql`), measured as `app_user` (NOBYPASSRLS — a superuser
bypasses RLS whatever `FORCE` says, and would measure an unfiltered scan).

Getting that gate to measure anything real took four CI failures, each a
distinct way the test lied:

1. **No index plan.** A freshly-inserted corpus queried in the same session has
   no planner statistics, so every predicate estimated `rows=1` and Postgres
   chose `Limit → Sort → Nested Loop` over the vector index — recall 1.000 for
   *every* setting, because it was an exact sort in disguise. Fix: `ANALYZE` the
   seeded tables, and `SET enable_sort = off` during the ANN arms (at 2000 rows
   the planner still prefers an exact sort otherwise). The test now asserts
   `chunks_embedding_hnsw` appears in the `EXPLAIN` plan or it fails.
2. **Uniform random vectors.** In 768 dims every random pair is near-orthogonal,
   so all cosine distances collapse to ~1.0 ± 0.04 and `halfvec` (float16,
   ~1e-4) quantizes them into massive ties — recall 0.100 regardless of
   settings. Fix: a clustered corpus where the exact top-10 is unambiguous.
3. **Orthogonal distractors prove nothing.** The first clustered corpus put the
   other tenant's rows on axes orthogonal to the query, so they were *farther*
   than the querying tenant's rows and no scan was ever starved. Fix: tenant D's
   1800 rows must be strictly **nearer** to the query than any of tenant C's 200,
   while invisible to the filter — the honest multitenant crowd.
4. **`relaxed_order` alone still returned 0 rows** for two of five queries.

Failure 4 is the one this ADR is about. Reading pgvector's scan loop
(`src/hnswscan.c`, `src/hnswutils.c`, 0.8.7) gives two candidate causes. An
iterative scan stops resuming when either `so->tuples >= hnsw.max_scan_tuples`
(default 20000) **or** `MemoryContextMemAllocated(tmpCtx) > maxMemory`, where
`maxMemory = work_mem * hnsw.scan_mem_multiplier * 1024 + 256`. A 768-dim
`halfvec` element costs ~2 KB, so the default budget (1 × 4 MB) is spent after
roughly two thousand visited tuples — suspiciously close to this corpus size.
pgvector's own README says to "try increasing `scan_mem_multiplier` if increasing
`max_scan_tuples` does not improve recall."

But the measurement refuted the memory theory *for this corpus*: an arm at
`scan_mem_multiplier = 1` and an arm at `8` returned **identical** recall
(0.600). At 2000 rows the whole index is ~3 MB and fits the default 4 MB budget,
so memory was never the cap. The real cause was graph connectivity: tenant C put
its secondary vector component on axis `21+…` and tenant D on axis `401+…`, so
each cluster's C rows lived in a *different* HNSW neighbourhood from the 90
nearer D rows crowding the query. The search entered D's dense cluster and its
`discarded` heap — the only thing an iterative scan can resume from — drained
before it ever bridged to C's rows.

## Decision

1. **The vector channel sets two GUCs per transaction**, inside the existing
   `do $$ … exception when undefined_object` guard so an older pgvector without
   them no-ops instead of aborting (`enableIterativeScan()` in
   `apps/api/src/adapters/neon/stores/retrieval.ts`):
   - `hnsw.iterative_scan = relaxed_order` — **load-bearing**. This is what
     recovers recall under a selective filter. Measured: recall@10 of **0.000**
     with it off (the scan returned an empty LIMIT for all five queries) versus
     **1.000** with it on.
   - `hnsw.scan_mem_multiplier = 8` — **headroom for scale, not a fix for the
     test**. The recall test proves it is *not* load-bearing at 2000 rows (1× and
     8× measure identically). We set it because a production corpus will not fit
     in `1 × work_mem`, the source shows that is a hard stop on the scan, and
     raising it never hurts recall. `relaxed_order` is deliberately chosen over
     `strict_order`: strict order re-checks distances and can still under-fill a
     heavily filtered LIMIT, while relaxed order is allowed to return slightly
     out-of-order candidates. **Correction (ADR-0018):** a direct index-ordered
     `ORDER BY … LIMIT` does **not** re-sort those candidates. Both adapters now
     overfetch a bounded pool and explicitly materialize/re-sort before the final
     LIMIT. The historical recall observations below are not a guarantee for
     every randomized index build.
2. **The corpus is collinear within each cluster.** Both tenants place cluster
   *m* on the same two axes (primary *m*, secondary `400+m`), so D's crowd
   (offsets 0.020–0.082, distances 0.0002–0.0034) and C's answers (offsets
   0.12–0.39, distances 0.0072–0.0721) share one 2-D subspace and one strongly
   connected HNSW neighbourhood. D's rows stay strictly nearer than every C row,
   so a non-iterative scan still returns an empty LIMIT, but the iterative scan
   now walks straight through the crowd into C's rows instead of draining.
3. **The GUCs are pinned twice.** `db/tests/filtered_ann_recall.sql` proves the
   pair recovers recall against real pgvector 0.8.7 and asserts the index plan is
   used; `apps/api/src/adapters/neon/stores/retrieval.test.ts` pins the adapter
   side (`FILTERED_ANN_GUCS` / `renderFilteredAnnGucSql()`) without a database,
   so a refactor cannot silently drop one of the two `set_config` calls or the
   `undefined_object` guard.

## Consequences

- The §16.3 filtered-ANN gate is real and runs in CI: it fails if the plan is not
  an index scan, if `relaxed_order` does not fill the LIMIT, if recall@10 < 0.8,
  if iterative scans do not strictly beat the unaided scan, or if any other
  tenant's id leaks through the index path.
- **Honest scope of the memory finding.** `scan_mem_multiplier = 8` is justified
  by reading pgvector's source and by production-scale reasoning, *not* by a
  measurement on this branch — at 2000 rows the budget never binds. If a future
  large-corpus benchmark shows the default already suffices (e.g. because
  `work_mem` is raised instead), the multiplier can be revisited; the test's
  default-memory control arm exists to catch a regression in either direction.
- The investigation surfaced three independent test-validity bugs (no statistics,
  tie-prone random vectors, orthogonal distractors) that would each have let a
  meaningless "recall 1.000" pass. The plan assertion and the
  "iterative must strictly beat unaided" assertion are the guards that keep them
  from recurring.
- A production multitenant note stands (pgvector README, "Multitenancy"): one
  shared approximate index lets tenants affect each other's recall and latency.
  Iterative scans mitigate the recall side; if contention or latency becomes a
  problem at scale, the documented alternatives are list partitioning per tenant
  or separate tables — out of scope for v1's single shared index (§6.1).
