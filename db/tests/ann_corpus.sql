-- db/tests/ann_corpus.sql — synthetic corpus for the filtered-ANN recall test.
--
-- Two tenants: C owns 200 chunks (the one that queries), D owns 1800. So the
-- tenant predicate that production carries on every vector search matches ~10%
-- of the shared HNSW index — the situation pgvector's docs describe ("with the
-- default hnsw.ef_search of 40, only 4 rows will match on average") and its
-- Multitenancy note warns about when tenants share one approximate index.
-- Five of tenant C's 20 documents are `restricted` and readable only through
-- `document_acl`, so the ACL branch of the production predicate is exercised
-- too rather than short-circuited.
--
-- VECTOR SHAPE — clustered, not uniform random, and this is deliberate:
--   * tenant C is 20 clusters x 10 chunks. Cluster m lives on axis m; its chunk
--     p is `e_m + 0.8^p * e_(21 + 10m + p)`. Against the query `e_m` the ten
--     distances are 1 - 1/sqrt(1 + 0.8^2p): 0.293 down to 0.009, distinct and
--     far above halfvec's ~1e-4 precision, so the exact top-10 is unambiguous.
--     Every other tenant-C cluster is orthogonal to the query (distance 1).
--   * tenant D lives on axes 201..700, i.e. orthogonal to every query, so its
--     1800 rows are pure distractors: they dominate the index without ever
--     belonging in a result. That is the point of the test.
-- Uniform random vectors would NOT work: in 768 dimensions every random pair is
-- near-orthogonal, so all cosine distances land within ~0.04 of 1.0 and halfvec
-- (float16) quantizes them into massive ties. The first CI run of this test
-- measured recall 0.1 for both settings purely from tie-breaking order.
--
-- Run as the database OWNER: the owner/superuser bypasses RLS, which is exactly
-- why seeding happens here and measurement happens in filtered_ann_recall.sql
-- as `app_user` (NOBYPASSRLS) — the role the application really uses.
--
-- The corpus is dropped again by scripts/db-test.sh, pass or fail.
\set ON_ERROR_STOP on

DO $seed$
DECLARE
  tenant_c   constant uuid := '33333333-0000-4000-8000-00000000000c';
  tenant_d   constant uuid := '44444444-0000-4000-8000-00000000000d';
  user_c     constant uuid := '33333333-0000-4000-8000-0000000000c1';
  user_d     constant uuid := '44444444-0000-4000-8000-0000000000d1';
  docs_c     constant int  := 20;   -- 20 clusters x 10 chunks = 200 for tenant C
  docs_d     constant int  := 180;  -- 180 x 10 = 1800 distractors for tenant D
  restricted constant int  := 5;    -- of tenant C's docs, readable via document_acl
  per_doc    constant int  := 10;
  dims       constant int  := 768;  -- §6.1 halfvec(768)
  t          record;
  built      bigint;
BEGIN
  FOR t IN SELECT * FROM (VALUES
        (tenant_c, 'c', docs_c, user_c),
        (tenant_d, 'd', docs_d, user_d)) AS v(tid, tag, docs, uid)
  LOOP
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

    IF t.tag = 'c' THEN
      INSERT INTO document_acl (document_id, tenant_id, principal_type, principal_id)
      SELECT md5('ann-c-doc-' || g)::uuid, t.tid, 'user', t.uid::text
        FROM generate_series(1, restricted) g;

      -- Document g IS cluster g; chunk p sits 0.8^p off the cluster axis.
      INSERT INTO chunks (tenant_id, document_id, version_id, ordinal, page_start,
                          page_end, section_path, text, token_count, content_hash,
                          is_active, flags, embedding)
      SELECT t.tid,
             md5('ann-c-doc-' || g)::uuid,
             md5('ann-c-ver-' || g)::uuid,
             s.n, s.n + 1, s.n + 1, 'H2 §cluster ' || g,
             'tenant C cluster ' || g || ' chunk ' || s.n,
             8, 'ann-c-' || g || '-' || s.n, true, '{}',
             ('[' || (SELECT string_agg(
                        CASE ord
                          WHEN g THEN '1'
                          WHEN 21 + ((g * 10 + s.n) % 700)
                            THEN to_char(power(0.8::numeric, s.n), 'FM0.000000')
                          ELSE '0'
                        END, ',' ORDER BY ord)
                      FROM generate_series(1, dims) ord) || ']')::halfvec(768)
        FROM generate_series(1, t.docs) g
       CROSS JOIN generate_series(0, per_doc - 1) s(n);
    ELSE
      -- Axes 201..700 only: orthogonal to every cluster axis, so these 1800 rows
      -- can never be a correct answer but still occupy 90% of the index.
      INSERT INTO chunks (tenant_id, document_id, version_id, ordinal, page_start,
                          page_end, section_path, text, token_count, content_hash,
                          is_active, flags, embedding)
      SELECT t.tid,
             md5('ann-d-doc-' || g)::uuid,
             md5('ann-d-ver-' || g)::uuid,
             s.n, s.n + 1, s.n + 1, 'H2 §distractor ' || g,
             'tenant D distractor ' || g || ' chunk ' || s.n,
             8, 'ann-d-' || g || '-' || s.n, true, '{}',
             ('[' || (SELECT string_agg(
                        CASE ord
                          WHEN 201 + ((((g - 1) * 10) + s.n) % 500) THEN '1'
                          WHEN 201 + ((((((g - 1) * 10) + s.n) * 7) + 3) % 500)
                            THEN to_char(0.25 + (0.5 * ((((g - 1) * 10) + s.n) % 13)::numeric / 12),
                                         'FM0.000000')
                          ELSE '0'
                        END, ',' ORDER BY ord)
                      FROM generate_series(1, dims) ord) || ']')::halfvec(768)
        FROM generate_series(1, t.docs) g
       CROSS JOIN generate_series(0, per_doc - 1) s(n);
    END IF;
  END LOOP;

  SELECT count(*) INTO built FROM chunks WHERE tenant_id IN (tenant_c, tenant_d);
  IF built <> (docs_c + docs_d) * per_doc THEN
    RAISE EXCEPTION 'ANN CORPUS: built % chunks, expected %', built, (docs_c + docs_d) * per_doc;
  END IF;
  RAISE NOTICE 'ann corpus: % chunks (% for tenant C in % clusters, % distractors for tenant D)',
    built, docs_c * per_doc, docs_c, docs_d * per_doc;
END $seed$;

SELECT 'ann corpus: built' AS result;
