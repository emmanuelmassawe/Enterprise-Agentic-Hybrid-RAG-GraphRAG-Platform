# ADR-0015: Retrieval eval metrics are pure core; the runner waits for a live corpus

- Status: Accepted
- Date: 2026-11-29
- Relates to: agent.md §16.3 (testing and evals), §21 Phase 1 accept ("BM25 + vector outperform either alone on the seed set (recall@k/nDCG reported)"), §21 Phase 2 accept (rerank nDCG gain), §8.3 (RRF), §17 rule 1; ADR-0005 (BM25 adapter, still Proposed)

## Context

§16.3 asks for retrieval metrics **per channel and combined** — recall@k, MRR,
nDCG for vector-only, BM25-only, fused, fused+rerank — plus a CI regression gate
that fails when a headline metric drops beyond a threshold versus `main`. Two
acceptance criteria hang off that math:

* Phase 1: "BM25 + vector outperform either alone on the seed set (recall@k/nDCG
  reported)".
* Phase 2: "fused+rerank shows measurable nDCG gain over fused-only".

Neither can be *measured* on this branch: there is no Neon project (so no BM25
index and no `hnsw.iterative_scan` to test — ADR-0005 is still Proposed), no R2
bucket and no `GEMINI_API_KEY`, therefore no ingested corpus to query and no
gold chunk ids to score against. What *can* be settled now is the arithmetic
itself, which is the part that would silently invalidate both claims if it were
wrong: nDCG gain formulas, whether the ideal ranking is truncated to k, whether
MRR is cut off, how duplicates in a ranked list are treated, and what a case
with no ground truth contributes to a mean.

A second question is how to get per-channel rankings at all. `/v1/search`
returns one fused list; asking it three times (vector-only, BM25-only, fused)
would need new request surface and would triple the paid query-embedding calls.

## Decision

1. **The metric math lives in `packages/core/src/eval-metrics.ts`** — pure
   functions over ranked id lists, next to `fusion.ts`, no I/O (§17 rule 1).
   They are unit-tested against hand-computed values written out in comments
   (`packages/core/src/eval-metrics.test.ts`), not against the implementation.
2. **Per-channel rankings are recovered from fusion, not re-queried.**
   `fuseRankings()` already records `ranks` per channel on each `FusedHit`
   (§8.3, kept internal), and `rankingsFromFused()` turns that into
   `{fused, perChannel:{vector,bm25,graph}}`. One retrieval run therefore yields
   the vector-only, BM25-only and fused columns; Phase 2's reranked column is
   the same list re-ordered, so `rerankGain()` compares like with like.
3. **Unscorable cases are skipped, never zeroed.** A case with no gold ids has
   no defined recall (0/0), so every metric returns `null`, `scoreCase()`
   returns `null`, and `summarizeRun()` reports `{scored, skipped}`. This
   matters immediately: the `evals/retrieval/golden.jsonl` rows shipped in
   Phase 0 are placeholders with `expected_chunk_ids: []`, and counting them as
   zeroes would make every channel look equally bad.
4. **Conventions are fixed here rather than per report**: `ranked` is
   best-first; duplicate ids collapse to their best occurrence (a channel cannot
   inflate its own recall by returning a chunk twice); MRR is *not* cut off at k
   (a buried answer scores 1/30, not 0); nDCG uses exponential gains
   `(2^gain − 1)/log2(rank + 1)` with the ideal ranking built from the gains
   available to that case and truncated to k, which reduces to the binary
   `1/log2(rank + 1)` form when no graded gains are supplied.
5. **`regressionGate()` is the §16.3 CI gate**, including the case where a
   measured run disappears from the report — dropping "fused+rerank" from the
   comparison must fail, not pass.
6. **The runner is deferred**: dataset loading, authenticated calls to
   `/v1/search` through the gateway, report writing, the CI-vs-nightly split and
   the stored baseline all land with the ADR-0005 BM25 spike, when a corpus and
   a lexical adapter exist to run against. Building them now would mean guessing
   the shape of the thing they measure.

## Consequences

**Positive**

- The arithmetic behind every quality claim in the roadmap is decided, typed and
  tested before any number is produced, so a "nDCG gain" reported in Phase 2
  cannot be an artifact of a wrong ideal-ranking or a double-counted chunk.
- Measuring per channel needs **no new API surface** and no extra paid calls.
- Adding the graph channel later is already accounted for (`perChannel.graph`).

**Negative**

- The Phase 1 acceptance item "BM25 + vector outperform either alone
  (recall@k/nDCG reported)" stays **unproven**; it joins the other
  credential-blocked items (BM25 spike, Queues spike, 50-page end-to-end run,
  filtered-ANN recall).
- Dead-until-used code: `eval-metrics.ts` has no production caller yet. It is
  310 lines (roughly a third of it the conventions comment) with 28 unit tests,
  and its first consumer is a script, so the carrying cost is low — but it is a
  bet that the runner will look as expected.
- The golden set is still two placeholder rows, so a report run today would
  score zero cases and skip two.

**Follow-ups**

- Seed `evals/retrieval/golden.jsonl` from public-domain PDFs (§16.3) once a
  corpus can be ingested; fill in `expected_chunk_ids` — the runner must refuse
  to report a mean over zero scored cases rather than printing 0.
- Wire `regressionGate()` into CI against a stored baseline from `main`, with
  the ≤20-case smoke subset and the nightly full run §16.3 describes.
- Extend the report with the cost/latency columns §16.3 asks for (cost per
  query, p95 TTFT per route) once metering rows from a real run are available.
