// merge_chunks — §7.2 stage 9, §6.2. Chunk nodes and their HAS_CHUNK edge.
//
// Params: $tenant_id (REQUIRED), $rows: list of
//   { id, document_node_id, document_id, ordinal }
// Returns: how many chunk nodes were merged, so the writer can detect a row
//          dropped because its Document node is missing (writes go in dependency
//          order for exactly this reason).
//
// Chunk TEXT is not stored here. Neo4j holds ids and structure only — the text
// lives in Neon and is hydrated behind the ACL check (§4.4 rule 5, §8.6). That is
// also why a graph breach cannot leak a document: there is no text to read.
//
// The reading-order chain is a SEPARATE statement (merge_next) rather than a
// second half of this one, so that this template's return value means exactly one
// thing and a caller can tell "wrote 150 chunks" from "chained 149 pairs".

UNWIND $rows AS row
MERGE (c:Chunk {id: row.id})
SET c.tenant_id = $tenant_id,
    c.document_id = row.document_id,
    c.ordinal = row.ordinal
WITH c, row
MATCH (d:Document {id: row.document_node_id})
WHERE d.tenant_id = $tenant_id
MERGE (d)-[:HAS_CHUNK]->(c)
RETURN count(c) AS written
