// chunks_for_entities — §8.1 graph channel, the direct (zero-hop) template.
//
// Used by: any route that has linked entities and wants the chunks that name
// them, with no traversal. This is the precise, cheap end of the catalog:
// `neighborhood` answers "what is connected to X", this answers "what states X".
// Params:  $tenant_id (uuid, REQUIRED), $entity_ids (list<uuid>), $limit (1..100).
//          $hops is accepted by the transport contract but deliberately unused
//          here — a template that ignores a parameter is safer than one that
//          silently widens its own traversal.
// Returns: chunk ids, a score, and the entity ids that matched. Never text
//          (§4.4 rule 5).
//
// Scoring: a chunk that mentions SEVERAL of the linked entities is stronger
// evidence than one that mentions a single entity, because co-mention inside one
// chunk is exactly the signal a relational question needs. The count is folded
// in with a log so that a boilerplate chunk naming twenty entities cannot
// outrank a precise one naming the two that matter.

MATCH (entity:Entity)
WHERE entity.tenant_id = $tenant_id
  AND entity.id IN $entity_ids

MATCH (chunk:Chunk)-[mention:MENTIONS]->(entity)
WHERE chunk.tenant_id = $tenant_id

WITH chunk,
     collect(DISTINCT entity.id) AS matched_entities,
     max(coalesce(mention.confidence, 0.0)) AS best_confidence

WITH chunk, matched_entities, best_confidence,
     size(matched_entities) AS mentions

RETURN chunk.id AS id,
       // best_confidence is the extraction stage's own estimate (§7.2); the
       // co-mention bonus is what makes this template more than a lookup.
       best_confidence * (1.0 + log(1.0 + toFloat(mentions))) AS score,
       matched_entities AS evidence
ORDER BY score DESC, id
LIMIT $limit
