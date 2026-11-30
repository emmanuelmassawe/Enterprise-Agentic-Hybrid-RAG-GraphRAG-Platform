# Evals (agent.md §16.3)

Golden datasets and regression gates. Phase 0 ships the format only;
runners and datasets land with the phases that need them:

- **Phase 1**: retrieval golden set (`retrieval/golden.jsonl`) — recall@k, MRR,
  nDCG@k. The metric math is implemented and unit-tested in
  `packages/core/src/eval-metrics.ts` (per-channel rankings come from
  `rankingsFromFused()`, so one fused run yields vector-only / BM25-only / fused
  columns); the **runner** that queries `/v1/search` and writes a report is
  deferred until a live corpus and a BM25 adapter exist — ADR-0015, ADR-0005.
- **Phase 2**: + nDCG gain gate for graph expansion (must beat vector+BM25).
- **Phase 3**: groundedness, citation precision, red-team ASR (CI ≤20 cases,
  nightly full run). `redteam/pdfs/` contains reproducible synthetic adversarial
  PDFs and provenance. `scripts/phase3_eval.py` is the real staging evaluator;
  setup/manifest/baseline requirements are in `staging/README.md`. Offline forced-
  provider and parser/scanner tests exist but **no live acceptance is claimed**.
  See `docs/phase-3.md` for implementation status.

## Record format

```jsonc
{
  "id": "r-0001",
  "tenant_id": "eval-tenant", // synthetic tenant, never prod data
  "question": "…",
  "expected_chunk_ids": ["…"], // ids only — no document text in evals
  "expected_answer_contains": ["…"],
  "labels": { "needs_graph": false },
}
```

Rules: eval data is synthetic or explicitly licensed; never copy customer
documents into this directory (§20.3).

The two rows currently in `retrieval/golden.jsonl` are **format placeholders**
with empty `expected_chunk_ids`. A case with no gold ids cannot be scored —
`scoreCase()` returns `null` and `summarizeRun()` counts it as `skipped`, never
as a zero — so a report over today's dataset scores 0 cases and must refuse to
print a mean (ADR-0015 §3).
