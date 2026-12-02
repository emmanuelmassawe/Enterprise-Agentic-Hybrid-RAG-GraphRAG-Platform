-- db/tests/schema_contract.sql — the schema the two runtimes assume (§6.1).
-- Run as the DATABASE OWNER after migrations, before the RLS tests.
--
-- Why this file exists: the api Worker (TypeScript/Kysely) and ingest-worker
-- (Python/psycopg) hand-write SQL against these tables. A column rename or a
-- narrowed CHECK constraint does not fail a build — it fails at 2am in
-- production. Every assertion here is a fact some adapter depends on, and the
-- message names the adapter so the fix is obvious.
--
-- Exits non-zero on the first violated contract (ON_ERROR_STOP).
\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- 1. Columns the adapters SELECT/INSERT, and columns that must NOT exist.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  required record;
  n int;
BEGIN
  -- (table, column) pairs read or written by apps/api/src/adapters/neon/*
  -- and services/ingest-graph/src/ingest_graph/adapters/neon_repo.py.
  FOR required IN
    SELECT * FROM (VALUES
      ('conversations',      'request_sha256'),
      ('agent_runs',         'request_sha256'),
      ('agent_runs',         'lease_expires_at'),
      ('agent_runs',         'result'),
      ('agent_runs',         'evidence_state'),
      ('agent_runs',         'reserved_usage'),
      ('agent_runs',         'usage_estimated'),
      ('tenants',            'id'),
      ('tenants',            'corpus_version'),
      ('tenants',            'plan'),
      ('tenants',            'status'),
      ('documents',          'current_version_id'),
      ('documents',          'status'),
      ('document_versions',  'r2_key'),
      ('document_versions',  'sha256'),
      ('document_versions',  'size_bytes'),
      ('document_versions',  'page_count'),
      ('document_versions',  'status'),
      ('document_versions',  'is_current'),
      ('document_versions',  'parse_report'),
      ('document_versions',  'embedding_space_id'),
      ('chunks',             'ordinal'),
      ('chunks',             'page_start'),
      ('chunks',             'page_end'),
      ('chunks',             'section_path'),
      ('chunks',             'text'),
      ('chunks',             'token_count'),
      ('chunks',             'content_hash'),
      ('chunks',             'embedding'),
      ('chunks',             'embedding_space_id'),
      ('chunks',             'is_active'),
      ('chunks',             'flags'),
      ('chunks',             'tsv'),
      ('ingestion_jobs',     'kind'),
      ('ingestion_jobs',     'stage'),
      ('ingestion_jobs',     'status'),
      ('ingestion_jobs',     'attempts'),
      ('ingestion_jobs',     'error_code'),
      ('ingestion_jobs',     'error_detail'),
      ('ingestion_jobs',     'locked_until'),
      ('ingestion_jobs',     'started_at'),
      ('ingestion_jobs',     'finished_at'),
      ('ingestion_jobs',     'stats'),
      ('ingestion_jobs',     'updated_at'),
      ('usage_events',       'ts'),
      ('usage_events',       'kind'),
      ('usage_events',       'provider'),
      ('usage_events',       'model'),
      ('usage_events',       'input_tokens'),
      ('usage_events',       'output_tokens'),
      ('usage_events',       'units'),
      ('usage_events',       'unit_price_snapshot'),
      ('usage_events',       'cost_micro_usd'),
      ('usage_events',       'cached'),
      ('usage_events',       'meta'),
      ('usage_events',       'event_id'),
      ('audit_log',          'actor'),
      ('audit_log',          'action'),
      ('audit_log',          'target_type'),
      ('audit_log',          'target_id'),
      ('audit_log',          'meta'),
      ('audit_log',          'at')
    ) AS v(tbl, col)
  LOOP
    SELECT count(*) INTO n
      FROM information_schema.columns c
     WHERE c.table_schema = 'public'
       AND c.table_name = required.tbl
       AND c.column_name = required.col;
    IF n = 0 THEN
      RAISE EXCEPTION 'SCHEMA CONTRACT: %.% is missing (neon_repo.py / neon stores select it)',
        required.tbl, required.col;
    END IF;
  END LOOP;
  RAISE NOTICE 'required columns: OK';
END $$;

DO $$
DECLARE
  forbidden record;
  n int;
BEGIN
  -- Columns that must NOT exist. Both runtimes put these ids in `meta`
  -- instead; if someone adds a real column, one runtime will keep writing
  -- meta and the other will expect the column (§14.3).
  FOR forbidden IN
    SELECT * FROM (VALUES
      ('usage_events',   'job_id',      'the job id rides in meta.jobId'),
      ('usage_events',   'document_id', 'document context rides in meta'),
      ('ingestion_jobs', 'document_id', 'resolve it via document_versions'),
      ('ingestion_jobs', 'request_id',  'request ids stay in logs, not rows')
    ) AS v(tbl, col, reason)
  LOOP
    SELECT count(*) INTO n
      FROM information_schema.columns c
     WHERE c.table_schema = 'public'
       AND c.table_name = forbidden.tbl
       AND c.column_name = forbidden.col;
    IF n <> 0 THEN
      RAISE EXCEPTION 'SCHEMA CONTRACT: %.% must not exist — %',
        forbidden.tbl, forbidden.col, forbidden.reason;
    END IF;
  END LOOP;
  RAISE NOTICE 'forbidden columns absent: OK';
END $$;

-- ---------------------------------------------------------------------------
-- 2. Vector shape (§6.1, §22 item 17): halfvec(768), generated tsv, indexes.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  atttypmod int;
  generated text;
  n int;
BEGIN
  SELECT a.atttypmod, a.attgenerated INTO atttypmod, generated
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
   WHERE c.relname = 'chunks' AND a.attname = 'embedding';

  -- halfvec(768) reports atttypmod = 768 (no +4 header like numeric).
  IF atttypmod <> 768 THEN
    RAISE EXCEPTION 'SCHEMA CONTRACT: chunks.embedding must be halfvec(768), atttypmod=%',
      atttypmod;
  END IF;

  SELECT a.attgenerated INTO generated
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
   WHERE c.relname = 'chunks' AND a.attname = 'tsv';
  IF generated <> 's' THEN
    RAISE EXCEPTION 'SCHEMA CONTRACT: chunks.tsv must be GENERATED ALWAYS ... STORED (§8.2)';
  END IF;

  -- The two retrieval legs must both be indexed (§8.1 vector, §8.2 lexical).
  SELECT count(*) INTO n FROM pg_indexes
   WHERE tablename = 'chunks' AND indexdef ILIKE '%hnsw%';
  IF n = 0 THEN
    RAISE EXCEPTION 'SCHEMA CONTRACT: no HNSW index on chunks.embedding';
  END IF;
  -- Reloptions alone are not graph evidence; migration 0006 rebuilds whenever
  -- it changes them, and the independent-build ANN gate measures the result.
  SELECT count(*) INTO n FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
   WHERE ns.nspname = 'public' AND c.relname = 'chunks_embedding_hnsw'
     AND c.reloptions @> ARRAY['m=64', 'ef_construction=256'];
  IF n <> 1 THEN
    RAISE EXCEPTION 'SCHEMA CONTRACT: chunks HNSW needs m=64, ef_construction=256 (migration 0006)';
  END IF;
  SELECT count(*) INTO n FROM pg_indexes
   WHERE tablename = 'chunks' AND indexdef ILIKE '%gin (tsv)%';
  IF n = 0 THEN
    RAISE EXCEPTION 'SCHEMA CONTRACT: no GIN index on chunks.tsv';
  END IF;

  -- The embedding space the seed uses must match the stored vector width.
  SELECT count(*) INTO n FROM embedding_spaces WHERE dims <> 768;
  IF n <> 0 THEN
    RAISE EXCEPTION 'SCHEMA CONTRACT: an embedding_spaces row has dims <> 768';
  END IF;
  RAISE NOTICE 'vector shape and indexes: OK';
END $$;

-- ---------------------------------------------------------------------------
-- 3. Uniqueness the adapters rely on for idempotency (§4.6, §7.1).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  expected record;
  n int;
BEGIN
  FOR expected IN
    SELECT * FROM (VALUES
      ('chunks',            'version_id, ordinal',            'ON CONFLICT upsert per stage 6'),
      ('document_versions', 'document_id, version',           'init-upload version numbering'),
      ('usage_events',      'event_id',                       'ON CONFLICT DO NOTHING metering'),
      ('embedding_spaces',  'provider, model, dims, task_doc, task_query',
                                                              'one space per model+dims+task')
    ) AS v(tbl, cols, why)
  LOOP
    SELECT count(*) INTO n
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
     WHERE c.relname = expected.tbl
       AND con.contype = 'u'
       AND pg_get_constraintdef(con.oid) LIKE '%(' || expected.cols || ')%';
    IF n = 0 THEN
      RAISE EXCEPTION 'SCHEMA CONTRACT: % needs UNIQUE (%) — %',
        expected.tbl, expected.cols, expected.why;
    END IF;
  END LOOP;
  RAISE NOTICE 'idempotency constraints: OK';
END $$;

-- ---------------------------------------------------------------------------
-- 4. CHECK constraints accept every value the code writes (§7.2, §7.4).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  item record;
  def text;
BEGIN
  FOR item IN
    SELECT * FROM (VALUES
      -- stages the Phase 1 runner writes, plus the Phase 2 graph stages it will
      ('ingestion_jobs',   'stage',  'fetch'),
      ('ingestion_jobs',   'stage',  'parse'),
      ('ingestion_jobs',   'stage',  'chunk'),
      ('ingestion_jobs',   'stage',  'scan'),
      ('ingestion_jobs',   'stage',  'embed'),
      ('ingestion_jobs',   'stage',  'index'),
      ('ingestion_jobs',   'stage',  'extract'),
      ('ingestion_jobs',   'stage',  'resolve'),
      ('ingestion_jobs',   'stage',  'graph'),
      ('ingestion_jobs',   'stage',  'finalize'),
      ('ingestion_jobs',   'stage',  'failed'),
      ('ingestion_jobs',   'status', 'queued'),
      ('ingestion_jobs',   'status', 'running'),
      ('ingestion_jobs',   'status', 'searchable'),
      ('ingestion_jobs',   'status', 'done'),
      ('ingestion_jobs',   'status', 'failed'),
      ('ingestion_jobs',   'kind',   'ingest'),
      ('ingestion_jobs',   'kind',   'graph_rebuild'),
      ('ingestion_jobs',   'kind',   'graph_retry'),
      ('documents',        'status', 'pending_upload'),
      ('documents',        'status', 'uploaded'),
      ('documents',        'status', 'processing'),
      ('documents',        'status', 'searchable'),
      ('documents',        'status', 'ready'),
      ('documents',        'status', 'failed'),
      ('documents',        'status', 'deleted'),
      ('document_versions','status', 'pending_upload'),
      ('document_versions','status', 'uploaded'),
      ('document_versions','status', 'processing'),
      ('document_versions','status', 'searchable'),
      ('document_versions','status', 'ready'),
      ('document_versions','status', 'failed'),
      ('usage_events',     'kind',   'llm'),
      ('usage_events',     'kind',   'embedding'),
      ('usage_events',     'kind',   'rerank'),
      ('usage_events',     'kind',   'guard'),
      ('usage_events',     'kind',   'storage')
    ) AS v(tbl, col, val)
  LOOP
    SELECT string_agg(pg_get_constraintdef(con.oid), ' ') INTO def
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (con.conkey)
     WHERE c.relname = item.tbl AND con.contype = 'c' AND a.attname = item.col;

    IF def IS NULL THEN
      RAISE EXCEPTION 'SCHEMA CONTRACT: %.% has no CHECK constraint', item.tbl, item.col;
    END IF;
    IF position(quote_literal(item.val) in def) = 0 THEN
      RAISE EXCEPTION 'SCHEMA CONTRACT: %.% CHECK does not allow ''%'' (%)',
        item.tbl, item.col, item.val, def;
    END IF;
  END LOOP;
  RAISE NOTICE 'check constraints accept every written value: OK';
END $$;

-- ---------------------------------------------------------------------------
-- 5. Row Level Security (§12.3): enabled, FORCED, and tenant-scoped.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  flags record;
  pol text;
  policies int;
  -- Mirrors the list the migration applies policies to, plus `tenants` (whose
  -- predicate keys on `id` rather than `tenant_id`) and `llm_cache`.
  tenant_tables text[] := ARRAY[
    'tenants','users','documents','document_versions','document_acl','chunks',
    'entities','ingestion_jobs','usage_events','audit_log','conversations',
    'messages','agent_runs','agent_steps','guardrail_events','approvals',
    'email_outbox','review_queue','answer_feedback','llm_cache'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    SELECT c.relrowsecurity, c.relforcerowsecurity INTO flags
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = t;
    IF flags IS NULL THEN
      RAISE EXCEPTION 'SCHEMA CONTRACT: table % does not exist', t;
    END IF;
    IF NOT flags.relrowsecurity THEN
      RAISE EXCEPTION 'RLS CONTRACT: % has no ENABLE ROW LEVEL SECURITY', t;
    END IF;
    -- FORCE matters: the owner role bypasses RLS unless it is forced (§12.3).
    IF NOT flags.relforcerowsecurity THEN
      RAISE EXCEPTION 'RLS CONTRACT: % is not FORCE ROW LEVEL SECURITY', t;
    END IF;
    SELECT string_agg(pg_get_expr(p.polqual, p.polrelid), ' ') INTO pol
      FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
     WHERE c.relname = t AND p.polname = 'tenant_isolation';
    IF pol IS NULL OR position('app.tenant_id' in pol) = 0 THEN
      RAISE EXCEPTION 'RLS CONTRACT: %.tenant_isolation must compare against app.tenant_id', t;
    END IF;
  END LOOP;

  -- Global reference tables must be readable by every tenant session (§6.1).
  FOREACH t IN ARRAY ARRAY['plans','embedding_spaces'] LOOP
    SELECT count(*) INTO policies FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
     WHERE c.relname = t AND p.polname = 'global_read';
    IF policies = 0 THEN
      RAISE EXCEPTION 'RLS CONTRACT: % needs a global_read policy', t;
    END IF;
  END LOOP;
  RAISE NOTICE 'row level security: OK';
END $$;

-- ---------------------------------------------------------------------------
-- 6. app_user is NOBYPASSRLS and cannot rewrite history (§12.3 rule 4).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  tbl text;
  has_update boolean;
  has_delete boolean;
  has_insert boolean;
BEGIN
  SELECT rolname, rolsuper, rolbypassrls, rolcanlogin INTO r
    FROM pg_roles WHERE rolname = 'app_user';
  IF r.rolname IS NULL THEN
    RAISE EXCEPTION 'ROLE CONTRACT: app_user does not exist';
  END IF;
  IF r.rolsuper THEN
    RAISE EXCEPTION 'ROLE CONTRACT: app_user must not be SUPERUSER';
  END IF;
  IF r.rolbypassrls THEN
    RAISE EXCEPTION 'ROLE CONTRACT: app_user must be NOBYPASSRLS';
  END IF;
  IF NOT r.rolcanlogin THEN
    RAISE EXCEPTION 'ROLE CONTRACT: app_user must be able to LOG IN';
  END IF;

  -- usage_events / audit_log are append-only metering and history (§14.3).
  FOREACH tbl IN ARRAY ARRAY['usage_events','audit_log'] LOOP
    SELECT coalesce(bool_or(p.privilege_type = 'UPDATE'), false),
           coalesce(bool_or(p.privilege_type = 'DELETE'), false),
           coalesce(bool_or(p.privilege_type = 'INSERT'), false)
      INTO has_update, has_delete, has_insert
      FROM information_schema.role_table_grants p
     WHERE p.grantee = 'app_user' AND p.table_name = tbl;
    IF has_update OR has_delete THEN
      RAISE EXCEPTION 'ROLE CONTRACT: app_user must not UPDATE/DELETE %', tbl;
    END IF;
    IF NOT has_insert THEN
      RAISE EXCEPTION 'ROLE CONTRACT: app_user must be able to INSERT into %', tbl;
    END IF;
  END LOOP;
  RAISE NOTICE 'app_user role contract: OK';
END $$;

-- ---------------------------------------------------------------------------
-- 7. The graph projection state is observable (§7.2 line 537, migration 0003).
--
-- `graph_pending` is what distinguishes "this document mentions nothing" from
-- "stage 9 never ran", and `graph_error_code` says why. Both are read by the
-- Python worker (services/ingest-graph/.../adapters/neon_repo.py) and by the
-- rebuild path, so a rename here would silently break them: assert the columns,
-- their types, the DEFAULT that keeps pre-existing rows honest, and the PARTIAL
-- index whose predicate is the whole reason the flag is cheap to query.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  idx record;
  granted int;
BEGIN
  SELECT column_name, data_type, is_nullable, column_default INTO r
    FROM information_schema.columns
   WHERE table_name = 'document_versions' AND column_name = 'graph_pending';
  IF r.column_name IS NULL THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: document_versions.graph_pending is missing';
  END IF;
  IF r.data_type <> 'boolean' THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: graph_pending must be boolean, got %', r.data_type;
  END IF;
  IF r.is_nullable <> 'NO' THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: graph_pending must be NOT NULL';
  END IF;
  -- DEFAULT false: a row that predates the migration is not retroactively
  -- claimed to be incomplete, and the worker sets the flag when the state
  -- becomes true rather than the schema guessing at history.
  IF r.column_default IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: graph_pending must DEFAULT false, got %', r.column_default;
  END IF;

  SELECT column_name, data_type INTO r
    FROM information_schema.columns
   WHERE table_name = 'document_versions' AND column_name = 'graph_error_code';
  IF r.column_name IS NULL THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: document_versions.graph_error_code is missing';
  END IF;
  IF r.data_type <> 'text' THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: graph_error_code must be text, got %', r.data_type;
  END IF;

  SELECT indexname, indexdef INTO idx
    FROM pg_indexes
   WHERE tablename = 'document_versions' AND indexname = 'document_versions_graph_pending';
  IF idx.indexname IS NULL THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: the partial graph_pending index is missing';
  END IF;
  IF position('WHERE' in upper(idx.indexdef)) = 0 THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: the graph_pending index must be PARTIAL, got %', idx.indexdef;
  END IF;

  -- The worker writes both columns as app_user: a missing UPDATE grant would
  -- turn every stage-9 success into a failed projection with no graph_pending.
  SELECT count(*) INTO granted FROM information_schema.role_column_grants g
    WHERE g.grantee = 'app_user' AND g.table_name = 'document_versions'
      AND g.privilege_type = 'UPDATE'
      AND g.column_name IN ('graph_pending', 'graph_error_code');
  IF granted <> 2 THEN
    RAISE EXCEPTION 'GRAPH CONTRACT: app_user must be able to UPDATE both graph columns';
  END IF;

  RAISE NOTICE 'graph projection contract: OK';
END $$;

SELECT 'schema contract: ALL OK' AS result;
