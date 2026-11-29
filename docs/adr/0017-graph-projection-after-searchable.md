# ADR-0017: The graph is written after `searchable`, replayed from `extraction.jsonl`, and never blocks search

- Status: Accepted
- Date: 2026-11-29
- Relates to: agent.md §4.4 rules 1/2/5, §6.2 (Neo4j model), §7.2 stages 7–9, §7.4 ("graph failure must not block search"), §8.1 (entity linking), §8.6 (hydration), §12.3 rule 3 (closed Cypher catalog), §13.1 (gateway caching), §14.3–§14.5 (metering), §16.2 (RTO ≈ 4 h via `rebuild-graph`); ADR-0006 (one codebase, two processes), ADR-0007 (Queues + Workflows), ADR-0011 (model ids in config); `db/migrations/0003_graph_projection.sql`, `services/ingest-graph/src/ingest_graph/{graph,pipeline}/*`, `graph/{queries,writes}/*.cypher`

## Context

Phase 2 adds the third retrieval channel. Three facts about it drive every
decision below, and they pull in different directions:

1. **The graph is derived data.** §4.4 rule 1: "Neon + R2 are the source of truth.
   Neo4j is a rebuildable projection. If Neo4j is lost, rebuild from
   `extraction.jsonl` (no LLM calls) plus Neon ids." §16.2 makes that rebuild the
   documented recovery path inside a 4-hour RTO.
2. **Building it costs money and time.** Stage 7 is a batched, schema-constrained
   Gemini call per ~8 chunks; stage 8 embeds entities and may adjudicate borderline
   pairs with more calls. A 50-page PDF is ~150 chunks, so ~19 extraction calls
   before a single node exists.
3. **Search must not wait for it.** §7.2: "Documents become searchable (vector +
   BM25) after stage 6; stages 7–9 add graph capability asynchronously
   (`graph_pending` flag)." §7.4: "**Graph failure must not block search.**"

Before this ADR the `graph_pending` flag did not exist anywhere, so the state §7.2
names was unobservable: a version whose projection failed looked identical to one
whose projection was complete, and the only way to tell them apart was to traverse
the graph and notice the absence of edges — which is indistinguishable from "this
document mentions nothing".

Two further constraints came from the retrieval side rather than the ingest side.
§8.1's entity linking queries Neon's `entities` table and hands the resulting ids
to `graph-api`; §8.3 fuses the graph channel's chunk ids with the vector and BM25
channels' by **RRF over the same id space**; §8.6 hydrates the fused ids from Neon
behind the ACL. So the two stores have to agree on both entity ids and chunk ids,
or the graph channel silently contributes nothing while reporting success.

## Decision

**1. Stages 7–9 run inside the ingestion job, after `mark_searchable` and before
`finalize`, and they are not allowed to fail it.**

The runner marks the version searchable at stage 6 exactly as before, then runs
`extract → resolve → graph`, then finalizes. A failure in any of the three is
caught, logged as a warning, recorded in `document_versions.graph_error_code`, and
the job still completes as `done` with `graphPending: true` in its `ingest-done`
payload. Calling that job `failed` would tell an operator the document is not
searchable, which is the one thing that is not true.

Running them before `finalize` (rather than after) is deliberate: `finalize` bumps
`corpus_version`, which is in every retrieval cache key (ADR-0014), so bumping it
after the projection exists invalidates id-lists cached from before the graph was
there.

**2. `graph_pending` is a column, set in the same statement that publishes
searchability.** Migration 0003 adds `document_versions.graph_pending boolean NOT
NULL DEFAULT false` and `graph_error_code text`, with a **partial** index
(`WHERE graph_pending`) because the rows it covers are a small transient minority.
`mark_searchable` sets the flag to true in the same `UPDATE` that sets
`status = 'searchable'`: that is precisely the moment the invariant "findable by
vector + BM25, absent from the graph" becomes true, and setting it from stage 7
instead would leave a window — and a crash inside that window — in which a version
is searchable with no record that its graph is missing. `DEFAULT false` means rows
predating the migration are not retroactively claimed to be incomplete; the worker
sets the flag when the state becomes true rather than the schema guessing at
history.

**3. `extraction.jsonl` is written before anything touches Neo4j, and rewritten
once with the merge decisions.** Stage 7 writes the artifact to
`tenants/{t}/documents/{d}/v{n}/extraction.jsonl`. Stage 8 resolves entities and
writes the artifact **again**, this time carrying the tier-3/tier-4 decisions in
each chunk's `merges`. Only then does stage 9 write nodes. A crash in any other
order either loses the ability to rebuild (graph written, artifact not) or makes
the rebuild produce a different graph than ingestion did (artifact written before
the merges were decided).

Merges are recorded **per chunk** rather than per document because the artifact is
one JSON object per chunk line: a document-level field would have to live on line
1 and every reader would need to know that. A replay unions the merges of all
chunks, which is the same map.

**4. Rebuild makes zero model calls, enforced by the signature.**

```python
async def rebuild_document(objects, store, catalog, *, tenant_id, document_id,
                           version, version_id, title, batch_size) -> RebuildResult
```

There is no `Generator` and no `Embedder` parameter, so the function cannot call a
model even by accident — a test asserts the parameter list rather than trusting the
docstring. What it does verify, because a rebuild that silently forks the graph is
worse than one that fails: every recorded entity id must still equal
`uuid5(tenant, type, name_norm)`. A mismatch means the normalization rules changed
since the artifact was written, and replaying it would create duplicate entities
alongside the originals. The error names **counts**, never names (§12.4).

**5. Entity ids are shared with Neon; chunk ids are read back from Neon.**
`graph/ids.py` derives `entity_id = uuid5(GRAPH_NAMESPACE, tenant|type|name_norm)`
and that same value is the `entities` primary key in Neon and the `Entity.id` in
Neo4j. That is what lets §8.1 pass ids from one store to the other with no
translation layer. Chunk ids go the other way: `chunks.id` is Postgres's to mint,
so stage 7 reads `ordinal → id` back from Neon (`version_chunk_ids`) instead of
generating them. Reading them also makes stages 7–9 re-runnable from nothing but a
version id, which is what `graph_retry` needs.

**6. The tenant prefix on graph node ids stops at the service boundary.**
`Document.id` and `Chunk.id` are `"{tenant}:{uuid}"` inside Neo4j so a node id is
unique on its own rather than only in combination with a tenant predicate.
`graph/store.retrieve` strips our tenant's prefix before returning, because §8.3
fuses by chunk id and §8.6 hydrates by `chunks.id`: handing the api Worker the
composite would not error anywhere, it would just see ids that match nothing. A
*foreign* tenant's prefix is deliberately not stripped — mangling a leaked id into
something that looks like one of ours would be worse than returning an id that
hydrates to nothing.

**7. A merged mention takes the survivor's natural key, not just its id.**
`rebase_mention(mention, survivor)` carries the survivor's `name` and `name_norm`
with the id and folds the loser's surface form into `aliases`. Taking the id alone
would leave a chunk that mentions only the loser recording the loser's `name_norm`
under the survivor's id — breaking invariant 4's `uuid5` check, so the next rebuild
would refuse the artifact as drifted. The loser's name survives as an alias because
§8.1's entity linking matches aliases: dropping it would cost retrieval, not just a
node.

**8. Entity vectors use the document task; reuse beats recomputation.** Stage 8
embeds entity names with `RETRIEVAL_DOCUMENT`, because §8.1's linker embeds the
*query* with `RETRIEVAL_QUERY` and compares — that asymmetry is what the embedding
model was trained for, and using the query task on both sides would be the actual
mistake. The text embedded is `"{type}: {name}"`: the type disambiguates "Apple"
the Organization from "apple" the Product, and aliases are excluded because an
entity's alias set grows with the corpus, so a vector that included it would make
resolution depend on ingestion order. Before embedding anything, stage 8 reads
`entity_embeddings(ids)` and embeds only what Neon does not already hold; the
upsert's `coalesce` keeps a stored vector when the call supplies none (§14.4).

**9. Under-merge by default, and count what was declined.** Resolution runs four
tiers in ascending cost: normalization (free — identity *is* the normalized key),
alias matching within a type (a dictionary), embedding similarity within a type
above 0.93, and LLM adjudication only for the 0.86–0.93 band, capped by
`adjudication_budget` (12). Pairs the budget does not reach are **deferred and
reported**, not merged anyway: a merge is irreversible and every later traversal
inherits it, while a missed merge costs one node. Tier 4 is also a switch
(`adjudicate=False`), so an operator under a spend limit can drop to tiers 1–3 and
keep ingesting. An adjudicated "no" records nothing — keeping two entities separate
is the default state, and writing a decision for it would bloat the artifact with
non-events.

**10. The AI Gateway cache key header is config, not a constant.** §3.4 asks for "a
custom cache key that includes `tenant_id` **(verify the header name)**". Since the
spec itself marks the name unverified and this branch cannot reach the Cloudflare
docs, `GATEWAY_CACHE_KEY_HEADER` defaults to `cf-aig-cache-key` and is overridable;
a live-docs check then changes one default instead of one code path. The key itself
is `"{tenant}:{document}:v{n}:extract:{batch_index}:{sha256(prompt)[:16]}"` — the
tenant prefix is §13.1's isolation requirement, and both the index and the digest
are present because either alone collides (the index across documents of the same
length, the digest across two identical batches in one document), and a collision
would answer one batch with another batch's entities. `cached` is always reported
`false`: the gateway does not say so in the response body, and guessing `true`
would under-report spend, which is the unsafe direction for a budget (§14.3).

**11. Quarantined chunks are excluded from the graph entirely.** A chunk flagged at
stage 4 (§10.4) is not extracted, not sent to a model, and gets no `Chunk` node.
Its entities would make it discoverable through the graph channel, and
`expand_context` walks `NEXT` edges, so even a *neighbour* of a flagged chunk could
surface its text. Excluding it at stage 7 also means the artifact never contains
it, so a rebuild cannot reintroduce it.

**12. `make rebuild-graph TENANT=…` publishes a message; it does not touch Neo4j.**
The command enqueues one `graph_rebuild` body (ids only) and exits. §4.4 rule 2
makes the Python services the only Neo4j clients and the worker is the one holding
those credentials, so an operator's laptop needs no bolt:// route into the graph;
the worker already has the concurrency budget (§7.1) and the closed write catalog
(§12.3 rule 3); and a tenant-wide rebuild is long-running, so the queue's
visibility timeout handles interruption instead of an SSH session. The command
**requires** real queue credentials rather than accepting `build_client`'s
in-memory fallback: reporting "enqueued" for a message that went nowhere, to an
operator who has just lost their graph, is the failure mode this whole ADR exists
to prevent. `Settings.require` now treats an empty string as missing for the same
reason.

**13. A multi-document rebuild finishes before it reports.** One corrupt artifact
does not abort the sweep; failures are collected and raised together (first five,
then `…`) with the partial result attached, and `graph_pending` is cleared **only**
for versions that actually rebuilt. Clearing it for a version whose artifact is
corrupt would be the one way to make a missing projection invisible.

**14. A corrupt artifact is reported; a missing one triggers a full re-ingest.**
`graph_retry` distinguishes `ArtifactMissingError` (the version failed before stage
7 wrote anything → fall back to `run_ingest_job`, which is idempotent and reuses
embeddings by content hash) from a malformed artifact (a bug or a version mismatch
→ report it and leave the flag set). Re-extracting to paper over corruption would
overwrite the evidence and pay for it twice.

**15. The flag is reported through the document read, but only when it is true.**
`GET /v1/documents/{id}` returns `ingestion.graphPending` and
`ingestion.graphErrorCode`, taken from the **version** row rather than the job row:
the flag outlives the job, which is what makes "why is this document missing from
the graph?" answerable days later. `false` is omitted (`version?.graphPending ||
undefined`) so presence alone means "there is a gap", and a mapper that reads
`row.graph_pending === true` rather than `Boolean(row.graph_pending)` lets a
database predating migration 0003 keep serving reads — an absent column must read
as "not known to be missing", not as an error on every document.

## Consequences

**Positive**

- §7.4's rule is now structural rather than aspirational: the only way stages 7–9
  can affect the job's status is through `graph_pending`, and no path from a graph
  failure reaches `repo.fail`.
- §4.4 rule 1 is testable and tested: `tests/test_graph_pipeline.py` runs the real
  pipeline, rebuilds the same version from the artifact it wrote, and compares the
  two Neo4j call sequences statement for statement and parameter for parameter. If
  those diverge, `rebuild-graph` produces a different graph than ingestion did.
- The "zero LLM calls" half of the rule is enforced by a signature, not by
  discipline, and `RebuildResult.llm_calls` exists as a number so the claim is
  evidence rather than a comment.
- Operators get a query for "which versions have no graph?" that is an index scan
  over exactly the interesting rows.
- Extraction is metered per call, including calls whose output was entirely
  rejected — the tokens were bought either way (§14.3).

**Negative / costs**

- The artifact is written twice per document (stage 7, then stage 8). The second
  write is the same bytes plus merge decisions; the cost is one extra R2 PUT per
  version, which is noise next to ~19 Gemini calls.
- `document_versions` gains two columns and a partial index. The index is tiny by
  design, but it is one more thing a migration must maintain.
- A job that fails at stage 9 completes as `done`, which is correct for search and
  confusing for anyone reading only the status column. The gap is visible in three
  places: `document_versions.graph_pending` / `graph_error_code` (queryable, and
  what the §4.4 sweep consumes), the `graphPending` field the workflow result and
  `ingest-done` event both carry (`packages/contracts/src/queues.ts`), and
  `GET /v1/documents/{id}`'s `ingestion` block, which reports it only when true —
  presence means "there is a gap", so the healthy case costs nothing in the payload.
  The **list** read still returns summary fields only; adding the flag there would
  mean an N+1 over versions, so it waits for a caller that needs it.
- Under-merging means the graph will contain some duplicate entities ("ACME Corp"
  and "Acme Corporation" that tier 3 put in the borderline band and the budget did
  not reach). `deferred` is reported per job so the rate is visible; raising
  `adjudication_budget` trades tokens for a tighter graph.
- Excluding flagged chunks leaves `NEXT` gaps across quarantined regions, so
  `expand_context` cannot walk through them. That is the intended behaviour, but it
  means a heavily flagged document has a sparser graph.

**Open items (tracked, not blocking)**

- The gateway cache-key header name still needs a live-docs check (§3.4 flags it);
  until then caching is off by default (`GATEWAY_CACHE_TTL_S=0`), so the only risk
  is a missed cache hit, not a wrong one.
- Superseded versions' graph nodes are not deleted when a new version becomes
  current; `delete_document` handles explicit deletion only. A retention sweep is
  Phase 3 work (§7.1 allows a low-frequency Cron for retention cleanup).
- No `graph_retry` producer exists yet: the flag and the consumer are in place, and
  the enqueue path (an admin endpoint or the Cron that re-enqueues stale jobs) is
  Phase 3.
