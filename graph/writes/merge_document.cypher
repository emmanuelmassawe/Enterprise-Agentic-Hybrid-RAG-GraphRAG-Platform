// merge_document — §7.2 stage 9, §6.2. One row per document version.
//
// Params: $tenant_id (REQUIRED), $rows: list of
//   { id, document_id, version_id, title, ordinal_count }
//
// Idempotent by MERGE on `id`: a retried job, a `graph_rebuild` and a
// `graph_retry` all land on the same node. `SET` (not `ON CREATE SET`) refreshes
// the mutable fields, because a rebuild replays a NEWER extraction of the same
// document and stale metadata would outlive the data it describes.
//
// `tenant_id` is written from `$tenant_id` rather than from the row: the caller's
// authenticated tenant is the authority, and a row carrying a different tenant
// must not be able to write into it (§12.3 rule 1).

UNWIND $rows AS row
MERGE (d:Document {id: row.id})
SET d.tenant_id = $tenant_id,
    d.document_id = row.document_id,
    d.version_id = row.version_id,
    d.title = row.title,
    d.ordinal_count = row.ordinal_count,
    d.updated_at = datetime()
RETURN count(d) AS written
