-- db/tests/ann_corpus.sql — synthetic corpus for the filtered-ANN recall test.
--
-- Two tenants share one HNSW index, which is what §6.1 gives us and what
-- pgvector's "Multitenancy" note warns about. Tenant C (the one that queries)
-- owns 200 chunks in 20 clusters; tenant D owns 1800.
--
-- VECTOR SHAPE — clustered, collinear within a cluster, and adversarial across
-- tenants. All three properties are deliberate:
--   * Both tenants put cluster m on the SAME two axes: primary axis m and
--     secondary axis 400+m. Every row of cluster m therefore lives in one 2-D
--     subspace spanned by {e_m, e_(400+m)}, which keeps the HNSW graph for that
--     cluster strongly connected. (An earlier version gave C and D different
--     secondary axes; the search then entered D's dense cluster and its
--     `discarded` heap drained before it ever bridged to C's rows, so 2 of 5
--     queries returned ZERO results even with iterative scans on.)
--   * tenant C (queries, 10 per cluster): `e_m + (0.12 + 0.03p) * e_(400+m)`,
--     p = 0..9. Against the query `e_m` the ten distances are
--     `1 - 1/sqrt(1 + v^2)` = 0.0072 … 0.0721 — distinct and orders of
--     magnitude above halfvec's ~1e-4 precision, so the exact top-10 is
--     unambiguous. Every OTHER tenant-C cluster is orthogonal (distance 1.0).
--   * tenant D (crowd, 90 per cluster): `e_m + (0.02 + 0.0007j) * e_(400+m)`,
--     j = 0..89, i.e. distances 0.0002 … 0.0034 — ALL strictly nearer to the
--     query than any tenant-C row (0.0072), and all invisible to the filter.
--     This is the honest multitenant case: another tenant's similar documents
--     crowd yours out of the index scan, so with ef_search=40 the scan hands the
--     executor 40 rows the tenant filter rejects and `LIMIT 10` comes back EMPTY
--     unless iterative scans continue past them. Because C and D are collinear,
--     the iterative scan walks straight from the D crowd into C's rows instead
--     of draining, which is exactly the recovery §16.3 asks us to prove.
--
-- Uniform random vectors would not work at all: in 768 dims every random pair
-- is near-orthogonal, so all cosine distances land within ~0.04 of 1.0 and
-- float16 quantizes them into massive ties. The first CI run measured recall
-- 0.100 for both settings purely from tie-breaking order.
--
-- Run as the database OWNER (it bypasses RLS), which is exactly why measurement
-- happens in filtered_ann_recall.sql as `app_user` (NOBYPASSRLS) — the role the
-- application really uses. scripts/db-test.sh drops the corpus afterwards,
-- whether the measurement passed or failed.
\set ON_ERROR_STOP on

DO $seed$
DECLARE
  tenant_c   constant uuid := '33333333-0000-4000-8000-00000000000c';
  tenant_d   constant uuid := '44444444-0000-4000-8000-00000000000d';
  user_c     constant uuid := '33333333-0000-4000-8000-0000000000c1';
  user_d     constant uuid := '44444444-0000-4000-8000-0000000000d1';
  docs_c     constant int  := 20;   -- 20 clusters x 10 chunks = 200 for tenant C
  docs_d     constant int  := 180;  -- 180 x 10 = 1800 crowding rows for tenant D
  restricted constant int  := 5;    -- of tenant C's docs, readable via document_acl
  per_doc    constant int  := 10;
  clusters   constant int  := 20;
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
                          WHEN cv.axis THEN '1'
                          WHEN cv.axis2 THEN to_char(cv.off, 'FM0.000000')
                          ELSE '0'
                        END, ',' ORDER BY ord)
                      FROM generate_series(1, dims) ord) || ']')::halfvec(768)
        FROM generate_series(1, t.docs) g
       CROSS JOIN generate_series(0, per_doc - 1) s(n)
       CROSS JOIN LATERAL (SELECT g AS axis,
                                  400 + g AS axis2,
                                  0.12 + (0.03 * s.n)::numeric AS off) cv;
    ELSE
      -- 90 rows per cluster, every one nearer to the query than any tenant-C
      -- row, and none of them readable by tenant C.
      INSERT INTO chunks (tenant_id, document_id, version_id, ordinal, page_start,
                          page_end, section_path, text, token_count, content_hash,
                          is_active, flags, embedding)
      SELECT t.tid,
             md5('ann-d-doc-' || g)::uuid,
             md5('ann-d-ver-' || g)::uuid,
             s.n, s.n + 1, s.n + 1, 'H2 §crowd ' || g,
             'tenant D crowding chunk ' || g || ' ' || s.n,
             8, 'ann-d-' || g || '-' || s.n, true, '{}',
             ('[' || (SELECT string_agg(
                        CASE ord
                          WHEN dv.axis THEN '1'
                          WHEN dv.axis2 THEN to_char(dv.off, 'FM0.0000000')
                          ELSE '0'
                        END, ',' ORDER BY ord)
                      FROM generate_series(1, dims) ord) || ']')::halfvec(768)
        FROM generate_series(1, t.docs) g
       CROSS JOIN generate_series(0, per_doc - 1) s(n)
       CROSS JOIN LATERAL (SELECT ((g - 1) * per_doc) + s.n AS i) idx
       CROSS JOIN LATERAL (SELECT idx.i % clusters AS c,
                                  idx.i / clusters AS j) cj
       CROSS JOIN LATERAL (SELECT 1 + cj.c AS axis,
                                  401 + cj.c AS axis2,
                                  0.02 + (0.0007 * cj.j)::numeric AS off) dv;
    END IF;
  END LOOP;

  SELECT count(*) INTO built FROM chunks WHERE tenant_id IN (tenant_c, tenant_d);
  IF built <> (docs_c + docs_d) * per_doc THEN
    RAISE EXCEPTION 'ANN CORPUS: built % chunks, expected %', built, (docs_c + docs_d) * per_doc;
  END IF;
  RAISE NOTICE 'ann corpus: % chunks (% for tenant C in % clusters, % crowding rows for tenant D)',
    built, docs_c * per_doc, clusters, docs_d * per_doc;
END $seed$;

-- Rebuild the vector index from scratch over exactly the rows now live. CI runs
-- this script twice against the SAME database (the "migrations must be
-- idempotent" step): the first run inserts 2000 chunks and then ann_corpus_drop
-- deletes them, which leaves ~2000 DEAD elements in the HNSW graph. pgvector's
-- iterative scan counts dead tuples against its scan budget, so the second run
-- would measure a half-dead index and could starve — a non-deterministic failure
-- that has nothing to do with the recall under test. REINDEX gives both runs the
-- same clean, freshly-built graph, with new random element levels. Migration
-- 0006 strengthens the production chunk graph after independent builds exposed
-- empty neighborhoods at m=16; the corpus and assertions are unchanged (ADR-0019).
-- Run as owner.
REINDEX INDEX chunks_embedding_hnsw;

-- Real planner statistics. Without them every predicate estimates rows=1 and the
-- planner prefers an exact sort over the vector index for reasons that have
-- nothing to do with what this test measures (that was the second CI failure).
ANALYZE tenants;
ANALYZE users;
ANALYZE documents;
ANALYZE document_versions;
ANALYZE document_acl;
ANALYZE chunks;

SELECT 'ann corpus: built' AS result;
