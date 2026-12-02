# ADR-0019 — Strengthen the chunk HNSW graph, not the recall gate

Status: accepted for staging, pending native PR/main CI and live latency evaluation.

## Observed failure

Main CI run 46836949180 (commit 34b867a) failed its second of three independent
HNSW builds: one production query returned zero rows instead of ten. Average
recall@10 was 0.800; the per-query cardinality assertion correctly rejected it.
Other builds scored 1.000. Schema, role/RLS gates and the other CI jobs passed.
This is unrelated to deployment credentials and must not be fixed by rerunning
until green, accepting a majority of graph builds, or lowering thresholds.

Iterative scanning can only explore reachable graph candidates. An adversarial
shared index with tightly clustered vectors and tenant filtering can exhaust
its reachable neighborhood despite available scan memory. The former claim
that the default graph is stable on this corpus was too strong. A bounded
materialized candidate pool and outer sort (ADR-0018) correct ordering, not
missing graph connectivity.

## Decision

Migration `0006_chunks_hnsw_connectivity.sql` changes **only the chunks index**
from `m=16, ef_construction=64` to `m=64, ef_construction=256`, and rebuilds it.
The entities index is unchanged: this experiment does not establish an entity
linking improvement. Do not rewrite the historical baseline migration.

- The ALTER and REINDEX execute in a single migration transaction. Reloptions
  alone are insufficient to repair an already-built graph.
- On replay, if both settings match, there is no rebuild; tested using unchanged
  `relfilenode`. Failure rolls back the setting change and rebuild together.
- Schema contract pins the desired chunk index settings. It cannot prove graph
  quality: the native independent-build ANN gate remains mandatory.
- The corpus, query vectors, ACL/RLS predicates, candidate multiplier, scan GUCs,
  >=0.800 recall threshold, full-ten-results assertion and three sticky-failure
  independent graph builds are unchanged. There is no exact-search fallback.

## Local evidence and limitations

Sandbox only; no Neon credentials, production/staging SQL or provider calls.
Native PostgreSQL 17.6 from the npm embedded-postgres Linux package, with locally
compiled pgvector 0.8.7, reproduced failures using the unchanged SQL corpus/gate.
Exploratory wider search budgets and m=16/32 with ef_construction=256 did not
reliably pass; these were rejected and are not shipped. A common-coordinate
corpus experiment was also rejected; the checked-in geometry is unchanged.

At m=64/ef_construction=256, a fixed batch of 20 independent native graph builds
passed 20/20. After the actual migration was added, a separate fixed batch of
30 independent builds passed 30/30, including schema-contract verification and
migration replay verification. These are finite local observations, not a proof
for arbitrary corpora, a CI result or measured production latency.

A new embedded PostgreSQL test applies all earlier migrations, seeds the
unchanged corpus under the old graph, executes migration 0006, checks physical
rebuild and no-op replay, and requires **all three** independent graph builds to
pass the full SQL gate. It uses pgvector 0.8.7 but is not a Neon transport test.
Do not assert the old graph fails in every randomized build; it sometimes passes.

Additional native validation executed the SQL sequence twice on the same local
PostgreSQL database: all migrations, full schema and role contracts, two-tenant
seed, application-role RLS leakage suite, unchanged ANN corpus, three independent
HNSW builds and corpus cleanup. Both rounds passed (6/6 graph builds); this used
node-postgres to execute SQL, not the Docker/psql shell runner. Workspace build,
lint, typecheck and all tests passed (API 460, Python script safety 37).

## Operational cost and rollout

Higher graph connectivity increases index size, build time and insertion work.
This does not establish a search/ingestion latency or spend-budget win. CPU/memory,
index size, filtered recall and p95/p99 latency on a reviewed representative
corpus still need staging evaluation before Phase-3 acceptance.

This migration uses blocking `REINDEX INDEX` and must run in a maintenance window
with writers stopped. Existing staging has no real tenant corpus yet, but that
must be checked by its operator. On a large or active installation use a
separately reviewed concurrent replacement/index-swap plan; do not run this
blocking migration unreviewed. The migration wrapper statement/lock timeouts
remain unchanged: if the rebuild cannot finish within them it fails closed.

After review/merge and successful main CI, run the manual staging migration
workflow at the **new main SHA**, then deploy. Existing staging schema needs the
new migration before claiming it matches main. No automatic live migration or
Workers deployment is performed by this change. Do not weaken the green-main
CI requirement to bypass the current failure.
