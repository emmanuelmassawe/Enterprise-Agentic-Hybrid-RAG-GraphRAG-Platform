// delete_document — §6.2's deletion order, §4.4 rule 1.
//
// Params: $tenant_id (REQUIRED), $document_id (REQUIRED)
//
// Order is the reverse of the write order: the RELATES assertions this document
// made, then each chunk's MENTIONS and NEXT edges, then the Document node, then
// the Chunk nodes. RELATES is deleted explicitly and first because those edges
// point at entities that SURVIVE this call — DETACH DELETE on the chunks would
// not reach them, and leaving an assertion whose supporting chunk no longer
// exists is exactly the kind of quiet inconsistency a projection must not have.
//
// Every match is anchored on $tenant_id, so a document_id collision across
// tenants — or a forged one in a queue message — cannot reach another tenant's
// graph (§12.3 rule 1). Entity garbage collection is a separate template
// (gc_orphan_entities): it needs the set of entities this delete touched, which
// only the caller knows.

MATCH (d:Document {document_id: $document_id})
WHERE d.tenant_id = $tenant_id

OPTIONAL MATCH (d)-[:HAS_CHUNK]->(c:Chunk)
WHERE c.tenant_id = $tenant_id

// `mentioned` is constrained too, not merely reachable from an anchored chunk:
// these ids are handed to gc_orphan_entities, and a GC scoped by an id from
// another tenant would delete that tenant's entities (§12.3 rule 2).
OPTIONAL MATCH (c)-[mention:MENTIONS]->(mentioned:Entity)
WHERE mentioned.tenant_id = $tenant_id
OPTIONAL MATCH (c)-[next_out:NEXT]->(:Chunk)
OPTIONAL MATCH (:Chunk)-[next_in:NEXT]->(c)
// Anchored from THIS document's chunks rather than scanning every RELATES edge
// in the graph: a relation extracted from a chunk always has both endpoints
// mentioned by that same chunk (graph/extraction.py only links entities it found
// together), so walking out from `c` is complete AND uses the chunk index instead
// of a full label scan. On a 10M-edge graph that is the difference between a
// delete that costs milliseconds and one that holds locks while searches are in
// flight (§21 Phase 2: ingestion concurrent with retrieval).
OPTIONAL MATCH (c)-[:MENTIONS]->(:Entity)-[rel:RELATES]-(:Entity)
WHERE rel.tenant_id = $tenant_id
  AND rel.document_id = $document_id

WITH d,
     collect(DISTINCT c) AS chunks,
     collect(DISTINCT mention) AS mentions,
     collect(DISTINCT next_out) AS outgoing_next,
     collect(DISTINCT next_in) AS incoming_next,
     collect(DISTINCT rel) AS relates,
     // The entities this delete could have orphaned, so gc_orphan_entities can be
     // scoped to them instead of sweeping the whole tenant while searches are in
     // flight. Collected as ids because the entity nodes themselves survive.
     [entity IN collect(DISTINCT mentioned) WHERE entity IS NOT NULL | entity.id]
       AS touched_entities

DELETE relates, mentions, outgoing_next, incoming_next
DETACH DELETE d
FOREACH (chunk IN chunks | DETACH DELETE chunk)

// Counted from the collected lists, not from the deleted variables: aggregating
// over a node that no longer exists is not something to rely on.
RETURN size(chunks) AS chunks_deleted,
       size(relates) AS relates_deleted,
       size(mentions) AS mentions_deleted,
       touched_entities AS touched_entities
