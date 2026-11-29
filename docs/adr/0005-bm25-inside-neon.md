# ADR-0005: BM25 lexical search inside Neon via the LexicalIndex port

- Status: Proposed — decided by the Phase 1 spike (agent.md §8.2, §21 P1)
- Date: 2026-11-29

## Context

Hybrid retrieval needs a lexical (BM25) leg. The spec **locks** that BM25
runs inside Neon — never a separate search cluster — and forbids the
`pg_search`/ParadeDB extension. Two candidate implementations remain.

## Decision (port now, adapter after spike)

1. Define `LexicalIndex` port (search(query, tenant_id, k) → ids+scores).
2. Candidate A — **LakebaseBm25** (Neon's managed BM25 index) if the Phase
   1 spike confirms availability, arm64/region support, and latency.
3. Candidate B — **tsvector fallback**: generated `tsv` column + GIN index
   with `ts_rank_cd` (already in `db/migrations/0001_baseline.sql`), tuned
   to approximate BM25 ordering well enough for RRF fusion.
4. The spike measures recall@10/nDCG on the Phase 1 golden set and p95
   latency; results recorded by amending this ADR (ADR-0005 addendum).
5. RRF fusion (k=60) makes the two adapters drop-in compatible — switching
   is a config flag (`LEXICAL_ADAPTER`), not a migration.

## Consequences

- Positive: zero extra infra; one database for vectors + lexical.
- Negative: tsvector ranking is not true BM25 (length normalization differs);
  acceptable because RRF fuses ranks, not scores.
- Risk: LakebaseBm25 feature availability changes — port isolates us.
