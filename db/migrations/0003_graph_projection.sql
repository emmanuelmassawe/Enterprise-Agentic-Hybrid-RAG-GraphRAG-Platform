-- 0003_graph_projection.sql — make "searchable but the graph is not built yet"
-- a queryable state (agent.md §7.2 line 537, §4.4 rule 1, §7.4).
--
-- §7.2: "Documents become searchable (vector + BM25) after stage 6; stages 7-9
-- add graph capability asynchronously (`graph_pending` flag)." Until now that
-- flag did not exist, so the invariant it names was unobservable: a version whose
-- Neo4j projection failed to write looked identical to one whose projection is
-- complete, and the only way to tell them apart was to traverse the graph and
-- notice the absence of edges — which is indistinguishable from "this document
-- mentions nothing".
--
-- Two columns on `document_versions`, plus a partial index:
--
--   graph_pending     true from the moment the version becomes searchable until
--                     stage 9 has written the projection. DEFAULT false, so rows
--                     that predate this migration are not retroactively claimed
--                     to be incomplete — the worker sets the flag when the state
--                     actually becomes true, and clears it when it stops being
--                     true. History is not guessed at.
--   graph_error_code  the typed code (§7.4) of the last failure to build the
--                     projection, NULL when it is built. `graph_unavailable`
--                     means Neo4j was down; `llm_invalid_output` means extraction
--                     produced something unusable. Search keeps working in both
--                     cases, which is why this is a column and not a `failed`
--                     status: §7.4 "Graph failure must not block search."
--
-- The index is PARTIAL (`WHERE graph_pending`) because the rows it covers are a
-- small, transient minority: every healthy version has graph_pending = false, so
-- a full index would be almost entirely dead weight on the table the ingest
-- worker writes most. A partial index makes "which versions still need a graph?"
-- — the question `make rebuild-graph` and a `graph_retry` enqueue both ask — an
-- index scan over exactly the interesting rows.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS, so
-- re-applying the migrations converges instead of failing (CI applies them twice
-- to the same database on purpose).
BEGIN;

ALTER TABLE document_versions
  ADD COLUMN IF NOT EXISTS graph_pending    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS graph_error_code text;

COMMENT ON COLUMN document_versions.graph_pending IS
  'Searchable but the Neo4j projection is not written yet (agent.md §7.2 stages 7-9).';
COMMENT ON COLUMN document_versions.graph_error_code IS
  'Typed code (§7.4) of the last failed projection build; NULL once built.';

CREATE INDEX IF NOT EXISTS document_versions_graph_pending
  ON document_versions (tenant_id, id)
  WHERE graph_pending;

COMMIT;
