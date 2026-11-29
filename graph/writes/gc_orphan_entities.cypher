// gc_orphan_entities — §6.2: after a delete, drop entities nothing mentions.
//
// Params: $tenant_id (REQUIRED), $entity_ids (list; empty means sweep the tenant)
//
// Scoped to the entities a delete could have orphaned rather than the whole
// tenant, because ingestion runs concurrently with retrieval (§21 Phase 2
// acceptance) and a document deletion must not turn into a tenant-wide scan that
// holds locks while searches are in flight. A full sweep is a maintenance job,
// invoked with an empty list.
//
// §6.2's rule is "no MENTIONS". An entity with no MENTIONS but with RELATES edges
// is inconsistent by construction — every RELATES carries the chunk_id that
// asserted it, and that chunk mentioned both endpoints — so DETACH DELETE removes
// those dangling edges too rather than preserving a fact nothing evidences.
//
// Collected BEFORE deleting so the count is a fact about what was found, not an
// aggregate over variables that no longer resolve.

MATCH (e:Entity)
WHERE e.tenant_id = $tenant_id
  AND (size($entity_ids) = 0 OR e.id IN $entity_ids)
  AND NOT (:Chunk)-[:MENTIONS]->(e)

WITH collect(e) AS orphans
FOREACH (orphan IN orphans | DETACH DELETE orphan)
RETURN size(orphans) AS collected
