// neighborhood — §8.1 graph channel, 1..$hops expansion around linked entities.
//
// Used by: route=global (community/thematic questions) and as the default.
// Params:  $tenant_id (uuid, REQUIRED), $entity_ids (list<uuid>), $hops (1..4),
//          $limit (1..100).
// Returns: chunk ids and a score. NEVER chunk text (§4.4 rule 5) — hydration
//          happens in Neon, where the ACL check lives (§8.6).
//
// Hub damping (§8.1): an entity with a very high degree — "the company", "GDPR"
// — is weak evidence on its own, because it is mentioned everywhere. Its
// contribution is divided by log(1 + degree), so a neighbourhood reached
// through a rare entity outranks one reached through a hub. Without this the
// channel floods the fusion with chunks from the tenant's most-connected entity.
//
// The variable-length bound is the LITERAL 4, not $hops: Cypher does not accept
// a parameter in a relationship-length bound, and 4 is the contract's maximum
// (api/routers.py validates 1..4). `length(path) <= $hops` then applies the
// caller's real limit, so the template is still fully parameterized where it
// matters and cannot be widened past what the catalog allows.
//
// *0..4 (not *1..4) so a seed's own chunks are included at distance 0 and score
// highest: the chunks that mention the entity the question actually named are
// the strongest evidence the channel has.

MATCH (seed:Entity)
WHERE seed.tenant_id = $tenant_id
  AND seed.id IN $entity_ids

MATCH path = (seed)-[:RELATES*0..4]-(related:Entity)
WHERE related.tenant_id = $tenant_id
  AND length(path) <= $hops

WITH related, min(length(path)) AS hops_away

OPTIONAL MATCH (related)-[hub_edge:RELATES]-()
WITH related, hops_away, count(hub_edge) AS degree
WITH related, hops_away,
     1.0 / (1.0 + log(1.0 + toFloat(degree))) AS hub_factor,
     1.0 / (1.0 + toFloat(hops_away)) AS distance_factor

MATCH (chunk:Chunk)-[mention:MENTIONS]->(related)
WHERE chunk.tenant_id = $tenant_id

WITH chunk,
     max(coalesce(mention.confidence, 0.0) * hub_factor * distance_factor) AS score,
     // Evidence = the entities that justified this chunk, so a citation trail
     // can be reconstructed without a second graph round trip (§15.5).
     collect(DISTINCT related.id) AS evidence
RETURN chunk.id AS id, score, evidence
ORDER BY score DESC, id
LIMIT $limit
