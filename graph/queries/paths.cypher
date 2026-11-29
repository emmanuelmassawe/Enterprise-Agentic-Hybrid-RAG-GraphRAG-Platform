// paths — §8.1 graph channel, the multi-hop template (route=relational).
//
// Used by: relational/multi-hop questions, where the answer is a CONNECTION
// between two entities rather than a fact about one. "Who approved the ACME
// refund" links Organization:ACME and Person:<name>; neither entity's own chunks
// may state the link, but a path between them does.
// Params:  $tenant_id (uuid, REQUIRED), $entity_ids (list<uuid>, >= 2 useful),
//          $hops (1..4), $limit (1..100).
// Returns: chunk ids that EVIDENCE a path, a score, and the RELATES ids on that
//          path. Never text (§4.4 rule 5).
//
// Why the evidence chunks come off the EDGES: §6.2 stores one RELATES per
// supporting chunk, carrying chunk_id and document_id. So a path is not merely a
// shape in the graph — every hop names the chunk that asserted it, which is what
// makes a multi-hop answer citable instead of plausible.
//
// Pairwise, deduplicated by `a.id < b.id` so each unordered pair is walked once.
// Entity-linking returns <= entityLinkK (10) ids, so this is <= 45 pairs — the
// bound is a config constant, not a function of corpus size.
//
// The length bound is the LITERAL 4 because Cypher rejects a parameter there;
// 4 is also the contract maximum, and `length(p) <= $hops` applies the caller's
// real limit. shortestPath keeps this to one walk per pair rather than all
// simple paths, which is the difference between a 400 ms budget and a blown one.

MATCH (a:Entity)
WHERE a.tenant_id = $tenant_id
  AND a.id IN $entity_ids

MATCH (b:Entity)
WHERE b.tenant_id = $tenant_id
  AND b.id IN $entity_ids
  AND a.id < b.id

MATCH p = shortestPath((a)-[:RELATES*..4]-(b))
WHERE length(p) <= $hops
  AND ALL (node IN nodes(p) WHERE node.tenant_id = $tenant_id)
  AND ALL (rel IN relationships(p) WHERE rel.tenant_id = $tenant_id)

WITH p, relationships(p) AS rels, length(p) AS hops

UNWIND rels AS rel
WITH rel, hops
WHERE rel.chunk_id IS NOT NULL

WITH rel.chunk_id AS chunk_id,
     collect(DISTINCT rel.id) AS path_edges,
     // A shorter path is stronger evidence: 1/(1+hops) gives a 1-hop link 0.5,
     // a 4-hop chain 0.2, so a direct statement outranks a long inference.
     max(1.0 / (1.0 + toFloat(hops))) AS score

// The chunk node is re-matched rather than trusted from the edge property, so
// the tenant predicate is applied to a NODE (§12.3 rule 2) and a stale or
// hand-written edge cannot pull another tenant's chunk into the result.
MATCH (chunk:Chunk)
WHERE chunk.tenant_id = $tenant_id
  AND chunk.id = chunk_id

RETURN chunk.id AS id, score, path_edges AS evidence
ORDER BY score DESC, id
LIMIT $limit
