// merge_next — §7.2 stage 9, §6.2. The (:Chunk)-[:NEXT]->(:Chunk) reading order.
//
// Params: $tenant_id (REQUIRED), $rows: list of { id, ordinal } for ONE document
// version, in any order.
// Returns: how many NEXT edges were created.
//
// `collect` preserves input order and the ORDER BY before it fixes that order to
// `ordinal`, which is what makes `ordered[i] -> ordered[i+1]` the reading order
// rather than an arbitrary one. `range(0, size - 2)` is empty for a one-chunk
// document, so a single chunk simply gets no NEXT edge.
//
// Stale chains cannot survive a re-chunk: new ordinals mean new chunk ids, and
// delete_document removes the old nodes (and their edges) before a new version is
// written (§6.2's deletion order). That keeps this statement a pure function of
// its rows, so a retry is safe.
//
// Every row must belong to one document version. The writer batches per version
// precisely so this template never has to guess where one document ends.

UNWIND $rows AS row
MATCH (c:Chunk {id: row.id})
WHERE c.tenant_id = $tenant_id
WITH c, row
ORDER BY row.ordinal
WITH collect(c) AS ordered
UNWIND range(0, size(ordered) - 2) AS i
WITH ordered[i] AS from_chunk, ordered[i + 1] AS to_chunk
MERGE (from_chunk)-[edge:NEXT]->(to_chunk)
RETURN count(edge) AS written
