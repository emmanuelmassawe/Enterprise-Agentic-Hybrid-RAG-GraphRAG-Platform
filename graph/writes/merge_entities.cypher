// merge_entities — §7.2 stage 9, §6.2.
//
// Params: $tenant_id (REQUIRED), $rows: list of
//   { id, type, canonical_name, name_norm, aliases, description }
//
// `id` is uuid5 over the tenant, the type and the normalized name, computed in
// Python (graph/ids.py). Identity is therefore a pure function of the natural
// key and a rebuild reproduces it exactly — which is the whole point of Neo4j
// being a projection (§4.4 rule 1). MERGE matches on `id` ALONE: merging on the
// property map too would fork a node every time a description changed.
//
// Aliases are UNIONED, not replaced. An alias learned from document A is still
// true after document B is ingested, and losing it would break the entity
// linking that reads it (§8.1). The dedup is a `reduce` rather than
// `apoc.coll.toSet` on purpose: APOC is an extra server dependency, and §7.3
// budgets Neo4j at 3 GB heap with no mention of plugins — a writer that needs one
// would fail only in production.

UNWIND $rows AS row
MERGE (e:Entity {id: row.id})
ON CREATE SET
  e.tenant_id = $tenant_id,
  e.type = row.type,
  e.name_norm = row.name_norm,
  e.created_at = datetime()
WITH e, row
WITH e, row,
     coalesce(e.aliases, []) + coalesce(row.aliases, []) AS combined
WITH e, row,
     reduce(seen = [], alias IN combined |
       CASE WHEN alias IN seen THEN seen ELSE seen + alias END) AS unique_aliases
SET e.canonical_name = coalesce(row.canonical_name, e.canonical_name, row.name_norm),
    e.aliases = unique_aliases,
    e.description = coalesce(row.description, e.description)
RETURN count(e) AS written
