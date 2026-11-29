// expand_context — §8.1 graph channel, passage expansion around entity chunks.
//
// Used by: global/thematic routes and by the agent when a single chunk is too
// narrow to answer from. A chunk that names the linked entity is the ANCHOR; this
// template adds the chunks immediately before and after it in document order,
// following the NEXT edges the ingestion pipeline writes (§6.2).
// Params:  $tenant_id (uuid, REQUIRED), $entity_ids (list<uuid>), $limit (1..100).
// Returns: chunk ids, a score, and the anchor chunk each expansion came from.
//          Never text (§4.4 rule 5).
//
// Why neighbours score lower than the anchor: the anchor is the chunk that
// actually mentions the entity, so it is the evidence; its neighbours are
// context, included because a policy or a definition usually spans a paragraph
// boundary. Halving per step keeps that ordering honest and stops a single
// anchor from crowding the whole result set with its own surroundings.
//
// Expansion is ONE hop in each direction and stays inside the anchor's document:
// NEXT never crosses documents, and the explicit document_id check makes that a
// predicate the planner can use rather than a property of the data we hope holds.

MATCH (entity:Entity)
WHERE entity.tenant_id = $tenant_id
  AND entity.id IN $entity_ids

MATCH (anchor:Chunk)-[mention:MENTIONS]->(entity)
WHERE anchor.tenant_id = $tenant_id

WITH anchor, max(coalesce(mention.confidence, 0.0)) AS anchor_score

OPTIONAL MATCH (before:Chunk)-[:NEXT]->(anchor)
WHERE before.tenant_id = $tenant_id
  AND before.document_id = anchor.document_id

OPTIONAL MATCH (anchor)-[:NEXT]->(after:Chunk)
WHERE after.tenant_id = $tenant_id
  AND after.document_id = anchor.document_id

// One row per emitted chunk: the anchor at full score, each neighbour at half.
// A chunk reached as a neighbour of two anchors keeps the better score (max, in
// the aggregation below) rather than being listed twice.
WITH anchor, anchor_score,
     [{ id: anchor.id, score: anchor_score }]
     + [c IN collect(DISTINCT before) | { id: c.id, score: anchor_score * 0.5 }]
     + [c IN collect(DISTINCT after) | { id: c.id, score: anchor_score * 0.5 }]
     AS emitted

UNWIND emitted AS row

WITH row.id AS id,
     max(row.score) AS score,
     collect(DISTINCT anchor.id) AS anchors

RETURN id, score, anchors AS evidence
ORDER BY score DESC, id
LIMIT $limit
