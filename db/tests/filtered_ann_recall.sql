-- db/tests/filtered_ann_recall.sql — filtered ANN keeps its recall (§16.3, §6.1).
--
-- Production vector search (apps/api/src/adapters/neon/stores/retrieval.ts) is:
--
--   SELECT c.id … FROM chunks c JOIN documents d ON …
--    WHERE c.tenant_id = $1 AND c.is_active AND c.embedding IS NOT NULL
--      AND d.deleted_at IS NULL AND (d.visibility = 'tenant' OR EXISTS (…acl…))
--    ORDER BY c.embedding <=> $q::halfvec LIMIT $k
--
-- with `hnsw.iterative_scan = relaxed_order` set inside the same transaction.
-- pgvector applies filters AFTER the index scan, so with the default
-- `hnsw.ef_search = 40` a predicate that matches 10% of the table yields ~4
-- candidates and the LIMIT cannot even be filled. That is the recall loss
-- §16.3 asks us to test for, and exactly what pgvector's own "Multitenancy"
-- section warns about when tenants share one approximate index.
--
-- This builds a synthetic two-tenant corpus in which the querying tenant owns
-- 10% of the rows, then measures recall@10 against a brute-force exact ranking
-- with the setting OFF and ON, asserting:
--   * the ANN plan really uses `chunks_embedding_hnsw` — otherwise the numbers
--     are an exact scan in disguise and prove nothing;
--   * with `relaxed_order` the LIMIT is always filled (k rows);
--   * recall@10 with it is >= 0.8 and never worse than without it;
--   * no returned id belongs to the other tenant — checked from a session that
--     CAN see that tenant, so RLS cannot hide a leak from the assertion.
--
-- The corpus is deleted at the end (including when an assertion fails) so it
-- cannot disturb seed_two_tenants.sql / rls_leakage.sql on a second run.
--
-- Run as the database OWNER: app_user has no INSERT on `tenants`, and because
-- 0001 sets FORCE ROW LEVEL SECURITY the owner is filtered exactly like
-- app_user — which this file asserts up front rather than assumes.
\set ON_ERROR_STOP on

DO $test$
DECLARE
  tenant_c   constant uuid := '33333333-0000-4000-8000-00000000000c';
  tenant_d   constant uuid := '44444444-0000-4000-8000-00000000000d';
  user_c     constant uuid := '33333333-0000-4000-8000-0000000000c1';
  user_d     constant uuid := '44444444-0000-4000-8000-0000000000d1';
  docs_c     constant int  := 20;   -- 20 x 10 = 200 rows for the querying tenant
  docs_d     constant int  := 180;  -- 180 x 10 = 1800 rows for the other tenant
  restricted constant int  := 5;    -- of tenant C's docs, readable via document_acl
  per_doc    constant int  := 10;
  k          constant int  := 10;
  query_runs constant int  := 5;
  dims       constant int  := 768;  -- §6.1 halfvec(768)

  failures   text[]   := '{}';
  principals text[]   := ARRAY['user:' || user_c::text, 'role:admin'];
  ann_sql    text;
  plan_text  text;
  vec        text;
  ext        text;
  t          record;
  rec        record;
  prow       record;
  exact_ids  uuid[];
  ann_off    uuid[];
  ann_on     uuid[];
  recall_on  numeric := 0;
  recall_off numeric := 0;
  overlap    int;
  leaked     int;
  n          bigint;
  run        int;
BEGIN
  -- 0. Iterative scans need pgvector 0.8.0+ (§6.1 pins "pgvector >= 0.8").
  SELECT split_part(extversion, '-', 1) INTO ext
    FROM pg_extension WHERE extname = 'vector';
  IF ext IS NULL THEN
    RAISE EXCEPTION 'ANN RECALL: the vector extension is not installed';
  END IF;
  IF (string_to_array(ext, '.')::numeric[])[1:2] < ARRAY[0, 8]::numeric[] THEN
    RAISE EXCEPTION 'ANN RECALL: pgvector % has no hnsw.iterative_scan (need 0.8.0+)', ext;
  END IF;

  -- 1. Start clean. Deleting a tenant row cascades to its users, documents,
  --    versions, ACLs and chunks; the GUC has to match the row being deleted,
  --    because FORCE ROW LEVEL SECURITY applies to the owner too.
  PERFORM set_config('app.tenant_id', tenant_c::text, false);
  DELETE FROM tenants WHERE id = tenant_c;
  PERFORM set_config('app.tenant_id', tenant_d::text, false);
  DELETE FROM tenants WHERE id = tenant_d;

  PERFORM setseed(0.42);  -- reproducible corpus (the HNSW build is not, and
                          -- that is fine: the assertions have margins)

  FOR t IN SELECT * FROM (VALUES
        (tenant_c, 'c', docs_c, user_c),
        (tenant_d, 'd', docs_d, user_d)) AS v(tid, tag, docs, uid)
  LOOP
    PERFORM set_config('app.tenant_id', t.tid::text, false);

    INSERT INTO tenants (id, external_org_id, name, plan)
    VALUES (t.tid, 'org_ann_' || t.tag, 'ANN corpus tenant ' || upper(t.tag), 'pro');

    INSERT INTO users (id, tenant_id, email, role)
    VALUES (t.uid, t.tid, 'ann-' || t.tag || '@tenant-' || t.tag || '.test', 'admin');

    INSERT INTO documents (id, tenant_id, title, visibility, status, created_by)
    SELECT md5('ann-' || t.tag || '-doc-' || g)::uuid, t.tid,
           'ANN corpus ' || upper(t.tag) || ' doc ' || g,
           CASE WHEN t.tag = 'c' AND g <= restricted THEN 'restricted' ELSE 'tenant' END,
           'ready', t.uid
      FROM generate_series(1, t.docs) g;

    INSERT INTO document_versions (id, document_id, tenant_id, version, r2_key,
                                   sha256, size_bytes, page_count, status, is_current)
    SELECT md5('ann-' || t.tag || '-ver-' || g)::uuid,
           md5('ann-' || t.tag || '-doc-' || g)::uuid, t.tid, 1,
           'tenants/ann-' || t.tag || '/documents/' || g || '/v1/original.pdf',
           'sha-ann-' || t.tag || '-' || g, 2048, per_doc, 'ready', true
      FROM generate_series(1, t.docs) g;

    -- A mixed-visibility corpus, so the ACL EXISTS branch is exercised too.
    IF t.tag = 'c' THEN
      INSERT INTO document_acl (document_id, tenant_id, principal_type, principal_id)
      SELECT md5('ann-c-doc-' || g)::uuid, t.tid, 'user', t.uid::text
        FROM generate_series(1, restricted) g;
    END IF;

    INSERT INTO chunks (tenant_id, document_id, version_id, ordinal, page_start,
                        page_end, section_path, text, token_count, content_hash,
                        is_active, flags, embedding)
    SELECT t.tid,
           md5('ann-' || t.tag || '-doc-' || g)::uuid,
           md5('ann-' || t.tag || '-ver-' || g)::uuid,
           s.n, s.n + 1, s.n + 1, 'H2 §' || s.n,
           'synthetic ann corpus chunk ' || s.n || ' of ' || upper(t.tag) || ' doc ' || g,
           8, 'ann-' || t.tag || '-' || g || '-' || s.n, true, '{}',
           ('[' || (SELECT string_agg(((random() * 2) - 1)::text, ',' ORDER BY ord)
                      FROM generate_series(1, dims) ord) || ']')::halfvec(768)
      FROM generate_series(1, t.docs) g
     CROSS JOIN generate_series(0, per_doc - 1) s(n);
  END LOOP;

  -- 2. Prove RLS is really filtering this session, otherwise the "filtered" in
  --    filtered-ANN is not being measured at all.
  PERFORM set_config('app.tenant_id', tenant_c::text, false);
  SELECT count(*) INTO n FROM chunks;
  IF n <> docs_c * per_doc THEN
    RAISE EXCEPTION 'ANN RECALL: % saw % chunks, expected the % of tenant C — FORCE ROW LEVEL SECURITY is not applying',
      current_user, n, docs_c * per_doc;
  END IF;

  -- 3. The production query shape, verbatim (same joins, same predicates).
  ann_sql := $q$
    SELECT c.id
      FROM chunks c
      JOIN documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id
     WHERE c.tenant_id = $1
       AND c.is_active
       AND c.embedding IS NOT NULL
       AND d.deleted_at IS NULL
       AND (d.visibility = 'tenant'
            OR EXISTS (SELECT 1 FROM document_acl a
                        WHERE a.document_id = d.id
                          AND a.tenant_id = c.tenant_id
                          AND (a.principal_type || ':' || a.principal_id) = ANY($2)))
     ORDER BY c.embedding <=> $3::halfvec
     LIMIT $4
  $q$;

  FOR run IN 1..query_runs LOOP
    SELECT '[' || string_agg(((random() * 2) - 1)::text, ',' ORDER BY ord) || ']'
      INTO vec FROM generate_series(1, dims) ord;

    -- 3a. Ground truth: brute force, no index.
    EXECUTE 'SET enable_indexscan = off';
    EXECUTE 'SET enable_bitmapscan = off';
    EXECUTE 'SET enable_seqscan = on';
    exact_ids := '{}'::uuid[];
    FOR rec IN EXECUTE ann_sql USING tenant_c, principals, vec, k LOOP
      exact_ids := exact_ids || rec.id;
    END LOOP;

    -- 3b. ANN with pgvector's defaults (iterative scan off) …
    EXECUTE 'SET enable_seqscan = off';
    EXECUTE 'SET hnsw.ef_search = 40';
    EXECUTE 'SET hnsw.iterative_scan = off';
    ann_off := '{}'::uuid[];
    FOR rec IN EXECUTE ann_sql USING tenant_c, principals, vec, k LOOP
      ann_off := ann_off || rec.id;
    END LOOP;

    -- 3c. … and as production runs it.
    EXECUTE 'SET hnsw.iterative_scan = relaxed_order';
    ann_on := '{}'::uuid[];
    FOR rec IN EXECUTE ann_sql USING tenant_c, principals, vec, k LOOP
      ann_on := ann_on || rec.id;
    END LOOP;

    -- The plan must be the index path, or these numbers mean nothing.
    IF run = 1 THEN
      plan_text := '';
      FOR prow IN EXECUTE 'EXPLAIN (FORMAT TEXT) ' || ann_sql
                  USING tenant_c, principals, vec, k LOOP
        plan_text := plan_text || prow."QUERY PLAN" || ' ';
      END LOOP;
      IF position('chunks_embedding_hnsw' in plan_text) = 0 THEN
        failures := failures || format(
          'the ANN plan never used chunks_embedding_hnsw, so recall would be an exact scan in disguise: %s',
          plan_text);
      END IF;
    END IF;

    IF cardinality(exact_ids) <> k THEN
      failures := failures || format('query %s: the exact ranking returned %s rows, expected %s',
        run, cardinality(exact_ids), k);
    END IF;
    IF cardinality(ann_on) <> k THEN
      failures := failures || format(
        'query %s: with hnsw.iterative_scan = relaxed_order the ANN scan returned %s rows, expected the full %s',
        run, cardinality(ann_on), k);
    END IF;

    SELECT count(*) INTO overlap
      FROM unnest(ann_on) a(id) JOIN unnest(exact_ids) e(id) ON a.id = e.id;
    recall_on := recall_on + (overlap::numeric / k);
    SELECT count(*) INTO overlap
      FROM unnest(ann_off) a(id) JOIN unnest(exact_ids) e(id) ON a.id = e.id;
    recall_off := recall_off + (overlap::numeric / k);

    -- 3d. Cross-tenant leakage through the index path. Checked while scoped to
    --     tenant D, the one session where a leaked id would be visible.
    PERFORM set_config('app.tenant_id', tenant_d::text, false);
    SELECT count(*) INTO leaked FROM chunks
     WHERE id = ANY(ann_on) OR id = ANY(ann_off);
    IF leaked <> 0 THEN
      failures := failures || format('query %s: %s tenant-D chunk ids came back through the ANN index path',
        run, leaked);
    END IF;
    PERFORM set_config('app.tenant_id', tenant_c::text, false);
  END LOOP;

  recall_on  := recall_on  / query_runs;
  recall_off := recall_off / query_runs;

  IF recall_on < 0.8 THEN
    failures := failures || format('recall@%s with hnsw.iterative_scan = relaxed_order is %s, need >= 0.8',
      k, round(recall_on, 3));
  END IF;
  IF recall_on < recall_off THEN
    failures := failures || format('hnsw.iterative_scan made recall worse: %s with vs %s without',
      round(recall_on, 3), round(recall_off, 3));
  END IF;

  RAISE NOTICE 'filtered ANN recall@%: iterative_scan off = %, relaxed_order = % (querying tenant owns % of % rows)',
    k, round(recall_off, 3), round(recall_on, 3), docs_c * per_doc, (docs_c + docs_d) * per_doc;

  -- 4. Leave the database exactly as it was, THEN report — so a failure does not
  --    also leave 2000 synthetic chunks behind for the next run.
  EXECUTE 'RESET enable_seqscan';
  EXECUTE 'RESET enable_indexscan';
  EXECUTE 'RESET enable_bitmapscan';
  EXECUTE 'RESET hnsw.ef_search';
  EXECUTE 'RESET hnsw.iterative_scan';
  DELETE FROM tenants WHERE id = tenant_c;
  PERFORM set_config('app.tenant_id', tenant_d::text, false);
  DELETE FROM tenants WHERE id = tenant_d;
  PERFORM set_config('app.tenant_id', '', false);

  IF cardinality(failures) > 0 THEN
    RAISE EXCEPTION 'FILTERED ANN RECALL FAILED: %', array_to_string(failures, ' | ');
  END IF;
END $test$;

SELECT 'filtered ANN recall: ALL OK' AS result;
