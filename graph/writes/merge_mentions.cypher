// merge_mentions — §7.2 stage 9, §6.2. (:Chunk)-[:MENTIONS {confidence}]->(:Entity)
//
// Params: $tenant_id (REQUIRED), $rows: list of
//   { chunk_id, entity_id, confidence }
//
// Confidence on a repeat mention is taken as the MAX, not the latest: a second
// extraction of the same chunk with a weaker model must not downgrade evidence
// the graph already holds.

UNWIND $rows AS row
MATCH (c:Chunk {id: row.chunk_id})
WHERE c.tenant_id = $tenant_id
MATCH (e:Entity {id: row.entity_id})
WHERE e.tenant_id = $tenant_id
MERGE (c)-[m:MENTIONS]->(e)
SET m.confidence = CASE
      WHEN m.confidence IS NULL THEN row.confidence
      ELSE CASE WHEN row.confidence > m.confidence THEN row.confidence ELSE m.confidence END
    END,
    m.updated_at = datetime()
RETURN count(m) AS written
