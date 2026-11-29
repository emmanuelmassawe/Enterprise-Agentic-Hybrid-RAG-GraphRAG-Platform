-- 0002_rls_empty_tenant_context.sql — an EMPTY tenant context must fail closed,
-- not blow up (§12.3 rule 1).
--
-- 0001 built every `tenant_isolation` predicate as
--   tenant_id = current_setting('app.tenant_id', true)::uuid
-- That is fail-closed when the GUC was never set (missing_ok => NULL), but
-- `set_config('app.tenant_id', NULL, …)` and `SET app.tenant_id = ''` both
-- store the EMPTY STRING, and `''::uuid` raises
--   ERROR: invalid input syntax for type uuid: ""
-- so every statement in the session fails instead of returning zero rows.
-- db/tests/rls_leakage.sql §5 caught this on its first CI run.
--
-- Both runtimes bind the value as a parameter — `set_config('app.tenant_id',
-- $1, true)` in apps/api/src/adapters/neon/tenant.ts (which validates the id is
-- a UUID first, ADR-0010) and in
-- services/ingest-graph/src/ingest_graph/adapters/neon_repo.py — so this is
-- defence in depth: a future caller, a psql session, or a bug in the Python
-- worker must degrade to "no rows", never to a 500 per statement.
--
-- A malformed NON-empty value still raises. Deliberate: that is a programming
-- error worth being loud about, not a state to paper over.
--
-- Idempotent: DROP POLICY IF EXISTS then CREATE, so re-applying the migrations
-- converges on this definition instead of leaving 0001's predicate in place.
BEGIN;

DO $$
DECLARE
  t text;
  -- Same list 0001 applies `tenant_isolation` to, minus `tenants` (below), whose
  -- predicate keys on `id` rather than `tenant_id`.
  tenant_tables text[] := ARRAY[
    'users','documents','document_versions','document_acl','chunks','entities',
    'ingestion_jobs','conversations','messages','agent_runs','agent_steps',
    'usage_events','guardrail_events','approvals','email_outbox','review_queue',
    'answer_feedback','audit_log','llm_cache'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    -- $f$ quoting keeps the nested literals readable: the generated DDL needs
    -- plain 'app.tenant_id' and '' exactly as written here.
    EXECUTE format($f$
      CREATE POLICY tenant_isolation ON %I
        USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
        WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    $f$, t);
  END LOOP;

  DROP POLICY IF EXISTS tenant_isolation ON tenants;
  CREATE POLICY tenant_isolation ON tenants
    USING (id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (id = nullif(current_setting('app.tenant_id', true), '')::uuid);
END $$;

COMMIT;
