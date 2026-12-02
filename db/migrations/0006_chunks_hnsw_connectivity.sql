-- ADR-0019: filtered, tightly clustered tenants can exhaust a disconnected
-- HNSW neighborhood even with iterative scans. Strengthen the production chunk
-- graph, not the test thresholds/corpus/query or an exact-search substitution.
-- Rebuilding is required: changing reloptions alone does not repair old edges.
-- This is an offline/maintenance migration: REINDEX blocks writes. For large
-- deployments plan a separately reviewed concurrent index replacement instead.
-- Replay is a no-op once the desired graph has been successfully rebuilt.
DO $$
DECLARE
  options text[];
BEGIN
  SELECT c.reloptions INTO options FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'chunks_embedding_hnsw';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'chunks_embedding_hnsw is required before connectivity migration';
  END IF;
  IF NOT coalesce(options @> ARRAY['m=64', 'ef_construction=256'], false) THEN
    ALTER INDEX public.chunks_embedding_hnsw SET (m = 64, ef_construction = 256);
    REINDEX INDEX public.chunks_embedding_hnsw;
  END IF;
END $$;
