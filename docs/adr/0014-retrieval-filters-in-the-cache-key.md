# ADR-0014: Retrieval filter state is part of the retrieval-ids cache key

- Status: Accepted
- Date: 2026-11-29
- Relates to: agent.md §8.3 (fusion), §8.5 (cache keys/TTLs), §8.6 (hydration, authorization), §10.4 (quarantine), §17 rule 3

## Context

§8.5 specifies the retrieval-ids cache: **5 minutes**, ids and scores only,
keyed by tenant, ACL fingerprint, `corpus_version`, route and the sha256 of the
normalized query. It does not mention request **filters**, and Phase 1 has two
of them that change the candidate set:

* `documentIds` — a scoped search over an explicit subset (§8.3);
* `includeQuarantined` — whether chunks flagged at ingestion (§10.4,
  `injection_suspected`) are allowed into the candidate set.

With the key exactly as §8.5 lists it, two requests from the same tenant, same
ACL state, same route and same query text collide:

1. An admin runs `includeQuarantined: true` and the quarantined chunk ids are
   cached.
2. Within five minutes a normal member runs the same query without the flag and
   is served the cached id list — quarantined chunks included.

Hydration (§8.6) would still fetch those chunks' text, because authorization is
per-tenant/ACL, not per-quarantine-flag: quarantine is a *retrieval* filter, so
the leak happens at the cache layer and no later stage catches it. The same
argument applies in reverse for `documentIds` (an unfiltered list served to a
scoped query, or a scoped list served to a wide one).

## Decision

1. **`filtersFingerprint` is a required component of `retrievalIdsKey`.** In
   `packages/core/src/cache-keys.ts` the parameter is not optional, so a caller
   that forgets it fails to typecheck rather than silently widening or
   narrowing results (§17 rule 3).
2. **The fingerprint is canonical, not incidental.**
   `filtersFingerprint({documentIds, includeQuarantined})` sorts the ids and
   renders them as `-` when empty, then appends `q1`/`q0`. Order of ids in the
   request does not change the key; absence and empty array do not differ.
3. **Callers pass `{}` explicitly when there are no filters**
   (`apps/api/src/modules/retrieval/search.ts`), so "no filters" is a value in
   the key rather than an omitted segment.
4. **Only retrieval-affecting filter state belongs here.** Pagination, response
   shape and the answer-text path are not part of this key; §8.5's "no
   answer-text cache" rule is unchanged.
5. **Quarantine stays a retrieval filter, not an authorization rule.** Chunk
   flags are stored on `chunks.flags` and excluded from default retrieval; the
   ACL/authorization point remains hydration (§8.6). This ADR does not move
   that boundary — it stops the cache from crossing it.

## Consequences

**Positive**

- The five-minute id cache cannot serve a quarantined or out-of-scope id list
  to a request that did not ask for it.
- Adding a third retrieval filter later is a one-line change in a single pure
  function with an existing unit test, and the type system forces every call
  site to be revisited.

**Negative**

- Slightly lower hit rate: two requests that differ only in filters no longer
  share an entry. Given a 5-minute TTL and per-tenant scoping, the practical
  cost is negligible.
- The key is one segment longer. §8.5's list is now tenant / acl /
  corpus_version / route / **filters** / sha256(query); documentation and the
  spec's summary of the key must be read with this addition.

**Follow-ups**

- If Phase 3 adds retrieval-affecting filters (date range, entity type,
  language), extend `filtersFingerprint` rather than adding sibling segments,
  so the key stays a fixed-width shape.
- `evals/` should include a case that queries with and without
  `includeQuarantined` inside one TTL window and asserts different id sets, so
  a future refactor of the key cannot reintroduce the collision.
