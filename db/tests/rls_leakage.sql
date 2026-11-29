-- db/tests/rls_leakage.sql — tenant-isolation acceptance test (§12.3 rule 1/4).
-- MUST be run as `app_user` (NOBYPASSRLS). Exits non-zero on any leakage.
--
-- Scenario: session acts as Tenant A. Every check asserts that Tenant B is
-- invisible and unwritable, and that append-only tables reject mutation.
\set ON_ERROR_STOP on

SET app.tenant_id = '11111111-1111-4111-8111-111111111111';

-- 1. Read isolation: no Tenant B rows in any tenant-scoped table.
DO $$
DECLARE
  t text;
  n bigint;
  tenant_tables text[] := ARRAY[
    'users','documents','document_versions','document_acl','chunks','entities',
    'ingestion_jobs','usage_events','audit_log'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format(
      'SELECT count(*) FROM %I WHERE tenant_id = %L', t,
      '22222222-2222-4222-8222-222222222222') INTO n;
    IF n <> 0 THEN
      RAISE EXCEPTION 'RLS LEAK: % exposed % tenant-B rows', t, n;
    END IF;
    EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
    IF n = 0 THEN
      RAISE EXCEPTION 'RLS BUG: % returned zero rows for the active tenant', t;
    END IF;
  END LOOP;
  RAISE NOTICE 'read isolation: OK';
END $$;

-- 1b. Retrieval isolation (§8.1): the two channels that answer a query — chunk
--     ANN and entity name lookup — must both be tenant-scoped. All seeded rows
--     share one vector and both tenants own 'refund window', so a missing
--     predicate shows up as three rows where two are allowed.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM (
    SELECT id FROM chunks
     WHERE is_active
     ORDER BY embedding <=> ('[' || rtrim(repeat('0.01,', 768), ',') || ']')::halfvec(768)
     LIMIT 40
  ) ann;
  IF n <> 2 THEN
    RAISE EXCEPTION 'RLS LEAK: vector search returned % chunk rows, expected the 2 tenant-A rows', n;
  END IF;

  SELECT count(*) INTO n FROM entities WHERE name_norm = 'refund window';
  IF n <> 1 THEN
    RAISE EXCEPTION 'RLS LEAK: entity name lookup returned % rows, expected 1', n;
  END IF;
  RAISE NOTICE 'retrieval isolation (ANN + entity name): OK';
END $$;

-- 2. Write isolation: inserting a Tenant B row while scoped to A must fail.
DO $$
BEGIN
  BEGIN
    INSERT INTO documents (tenant_id, title, created_by)
    VALUES ('22222222-2222-4222-8222-222222222222', 'smuggled',
            'aaaaaaaa-0000-4000-8000-000000000001');
    RAISE EXCEPTION 'RLS LEAK: cross-tenant INSERT was accepted';
  EXCEPTION WHEN check_violation OR insufficient_privilege THEN
    RAISE NOTICE 'cross-tenant insert rejected: OK';
  END;
END $$;

-- 3. Update/delete isolation: Tenant B rows cannot be touched (0 rows affected).
DO $$
DECLARE n bigint;
BEGIN
  UPDATE documents SET title = 'pwned'
   WHERE id = 'dddddddd-0000-4000-8000-000000000003';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'RLS LEAK: cross-tenant UPDATE affected % rows', n; END IF;

  DELETE FROM chunks WHERE tenant_id = '22222222-2222-4222-8222-222222222222';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'RLS LEAK: cross-tenant DELETE affected % rows', n; END IF;
  RAISE NOTICE 'update/delete isolation: OK';
END $$;

-- 4. Own-tenant writes still work (RLS must not break the happy path).
DO $$
DECLARE n bigint;
BEGIN
  INSERT INTO documents (id, tenant_id, title, created_by)
  VALUES ('99999999-0000-4000-8000-000000000001',
          '11111111-1111-4111-8111-111111111111', 'own-tenant doc',
          'aaaaaaaa-0000-4000-8000-000000000001');
  SELECT count(*) INTO n FROM documents WHERE id = '99999999-0000-4000-8000-000000000001';
  IF n <> 1 THEN RAISE EXCEPTION 'RLS BUG: own-tenant insert invisible'; END IF;
  DELETE FROM documents WHERE id = '99999999-0000-4000-8000-000000000001';
  RAISE NOTICE 'own-tenant write: OK';
END $$;

-- 5. Missing OR empty tenant context = fail closed (§12.3 rule 1).
--    `set_config(…, NULL, …)` stores the empty string, which migration 0002
--    turns into NULL before the uuid cast: zero rows, and no error. An error
--    here would mean one bad tenant id breaks every statement in the session.
DO $$
DECLARE n bigint;
BEGIN
  PERFORM set_config('app.tenant_id', NULL, false);
  SELECT count(*) INTO n FROM chunks;
  IF n <> 0 THEN RAISE EXCEPTION 'RLS LEAK: % chunks visible with no tenant set', n; END IF;

  PERFORM set_config('app.tenant_id', '', false);
  SELECT count(*) INTO n FROM chunks;
  IF n <> 0 THEN RAISE EXCEPTION 'RLS LEAK: % chunks visible with an empty tenant id', n; END IF;
  SELECT count(*) INTO n FROM entities WHERE name_norm = 'refund window';
  IF n <> 0 THEN RAISE EXCEPTION 'RLS LEAK: % entities visible with an empty tenant id', n; END IF;

  -- The never-set state (current_setting(..., true) IS NULL) must behave the
  -- same way, so RESET rather than assign.
  EXECUTE 'RESET app.tenant_id';
  SELECT count(*) INTO n FROM chunks;
  IF n <> 0 THEN RAISE EXCEPTION 'RLS LEAK: % chunks visible after RESET', n; END IF;
  RAISE NOTICE 'fail-closed on missing/empty tenant: OK';
END $$;

SET app.tenant_id = '11111111-1111-4111-8111-111111111111';

-- 6. Append-only tables reject UPDATE/DELETE (§12.4).
DO $$
BEGIN
  BEGIN
    UPDATE usage_events SET cost_micro_usd = 0 WHERE event_id = 'evt_a_1';
    RAISE EXCEPTION 'AUDIT LEAK: usage_events UPDATE was accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'usage_events append-only: OK';
  END;
  BEGIN
    DELETE FROM audit_log WHERE true;
    RAISE EXCEPTION 'AUDIT LEAK: audit_log DELETE was accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'audit_log append-only: OK';
  END;
END $$;

-- 7. Global reference tables are readable but not writable by app_user.
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM embedding_spaces;
  IF n = 0 THEN RAISE EXCEPTION 'RLS BUG: embedding_spaces unreadable'; END IF;
  BEGIN
    INSERT INTO embedding_spaces (provider, model, dims, task_doc, task_query)
    VALUES ('evil', 'model', 768, 'RETRIEVAL_DOCUMENT', 'RETRIEVAL_QUERY');
    RAISE EXCEPTION 'PRIVILEGE LEAK: app_user wrote embedding_spaces';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'embedding_spaces read-only: OK';
  END;
END $$;

-- 8. app_user must not bypass RLS (§12.3 rule 1).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolbypassrls) THEN
    RAISE EXCEPTION 'SECURITY: % has BYPASSRLS', current_user;
  END IF;
  RAISE NOTICE 'no BYPASSRLS: OK (role=%)', current_user;
END $$;

SELECT 'rls_leakage: ALL CHECKS PASSED' AS result;
