// merge_relates — §7.2 stage 9, §6.2. (:Entity)-[:RELATES]->(:Entity)
//
// Params: $tenant_id (REQUIRED), $rows: list of
//   { id, subject_id, predicate, object_id, chunk_id, document_id, confidence }
//
// §6.2 stores ONE RELATES per supporting chunk, so `id` includes the chunk: two
// chunks asserting the same fact produce two edges. That is not redundancy — it
// is what makes `delete-document` able to remove exactly the assertions one
// document made, and what lets `paths` return the chunk that evidenced each hop
// instead of an uncitable shape in the graph.
//
// Self-loops are dropped: a relation from an entity to itself carries no
// information and would make every traversal one hop shorter than it looks.

UNWIND $rows AS row
WITH row
WHERE row.subject_id <> row.object_id
MATCH (a:Entity {id: row.subject_id})
WHERE a.tenant_id = $tenant_id
MATCH (b:Entity {id: row.object_id})
WHERE b.tenant_id = $tenant_id
MERGE (a)-[r:RELATES {id: row.id}]->(b)
SET r.tenant_id = $tenant_id,
    r.predicate = row.predicate,
    r.chunk_id = row.chunk_id,
    r.document_id = row.document_id,
    r.confidence = CASE
      WHEN r.confidence IS NULL THEN row.confidence
      ELSE CASE WHEN row.confidence > r.confidence THEN row.confidence ELSE r.confidence END
    END,
    r.updated_at = datetime()
RETURN count(r) AS written
