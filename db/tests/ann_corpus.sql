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
-- Run as the database OWNER: the owner/superuser bypasses RLS, which is exactly
-- why seeding happens here and measurement happens in filtered_ann_recall.sql
-- as `app_user` (NOBYPASSRLS) — the role the application really uses.
--
-- Vectors are 768-dim (`halfvec(768)`, §6.1) uniform random in [-1, 1] after
-- `setseed(0.42)`. The HNSW build itself is not reproducible, so the assertions
-- in the recall test carry margins instead of exact numbers.
--
-- Cost: ~2000 rows x 768 dimensions, a few seconds. The corpus is dropped again
-- by scripts/db-test.sh whether the measurement passed or failed.
\set ON_ERROR_STOP on

DO $seed$
DECLARE
  tenant_c   constant uuid := '33333333-0000-4000-8000-00000000000c';
  tenant_d   constant uuid := '44444444-0000-4000-8000-00000000000d';
  user_c     constant uuid := '33333333-0000-4000-8000-0000000000c1';
  user_d     constant uuid := '44444444-0000-4000-8000-0000000000d1';
  docs_c     constant int  := 20;   -- 20 x 10 = 200 chunks for the querying tenant
  docs_d     constant int  := 180;  -- 180 x 10 = 1800 chunks for the other tenant
  restricted constant int  := 5;    -- of tenant C's docs, readable via document_acl
  per_doc    constant int  := 10;
  dims       constant int  := 768;  -- §6.1 halfvec(768)
  t          record;
  built      bigint;
BEGIN
  PERFORM setseed(0.42);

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

  SELECT count(*) INTO built FROM chunks WHERE tenant_id IN (tenant_c, tenant_d);
  IF built <> (docs_c + docs_d) * per_doc THEN
    RAISE EXCEPTION 'ANN CORPUS: built % chunks, expected %', built, (docs_c + docs_d) * per_doc;
  END IF;
  RAISE NOTICE 'ann corpus: % chunks (% for tenant C, % for tenant D)',
    built, docs_c * per_doc, docs_d * per_doc;
END $seed$;

SELECT 'ann corpus: built' AS result;
