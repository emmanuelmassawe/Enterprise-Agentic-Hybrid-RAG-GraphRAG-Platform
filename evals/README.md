# Evals (agent.md §16.3)

Golden datasets and regression gates. Phase 0 ships the format only;
runners and datasets land with the phases that need them:

- **Phase 1**: retrieval golden set (`retrieval/golden.jsonl`) — recall@k, MRR.
- **Phase 2**: + nDCG gain gate for graph expansion (must beat vector+BM25).
- **Phase 3**: groundedness, citation precision, red-team ASR (CI ≤20 cases,
  nightly full run).

## Record format

```jsonc
{
  "id": "r-0001",
  "tenant_id": "eval-tenant",          // synthetic tenant, never prod data
  "question": "…",
  "expected_chunk_ids": ["…"],          // ids only — no document text in evals
  "expected_answer_contains": ["…"],
  "labels": { "needs_graph": false }
}
```

Rules: eval data is synthetic or explicitly licensed; never copy customer
documents into this directory (§20.3).
