-- db/tests/filtered_ann_recall.sql — filtered ANN keeps its recall (§16.3, §6.1).
--
-- Production vector search (apps/api/src/adapters/neon/stores/retrieval.ts) is:
--
--   SELECT c.id … FROM chunks c JOIN documents d ON …
--    WHERE c.tenant_id = $1 AND c.is_active AND c.embedding IS NOT NULL
--      AND d.deleted_at IS NULL AND (d.visibility = 'tenant' OR EXISTS (…acl…))
--    ORDER BY c.embedding <=> $q::halfvec LIMIT $k
--
-- This is the inner candidate query, now overfetched by annCandidateMultiplier.
-- A MATERIALIZED CTE and outer ORDER BY distance + 0, id restore order before
-- the final LIMIT k. `hnsw.iterative_scan = relaxed_order` is still transaction-local.
-- The old uncorrected LIMIT-k is retained as a diagnostic control (ADR-0018).
-- pgvector applies filters AFTER the index scan, so with the default
-- `hnsw.ef_search = 40` a predicate matching ~10% of the table can leave the
-- LIMIT unfilled. The corpus makes that bite: tenant D owns 1800 rows that are
-- all STRICTLY NEARER to the query than any of tenant C's 200, so an unaided
-- scan hands the executor 40 rows the tenant filter rejects. Assertions:
--
-- Migration 0006 pins the production graph to m=64, ef_construction=256.
-- Iterative scans alone do not guarantee connectivity (ADR-0019).
--
--   * the ANN plan really uses `chunks_embedding_hnsw` — otherwise the numbers
--     are an exact scan in disguise and prove nothing. This is not a theoretical
--     worry: the first two CI runs of this file both measured a Sort, once
--     because index scans were still disabled from the brute-force step and once
--     because the corpus had no planner statistics. This assertion caught both;
--   * with `relaxed_order` the LIMIT is always filled (k rows) and recall@k
--     is >= 0.8, while WITHOUT it the scan cannot fill the LIMIT and scores
--     strictly worse — the failure mode the setting exists to prevent;
--   * raising `hnsw.scan_mem_multiplier` (which the adapter now does) never
--     HURTS recall. An iterative scan loads every element it visits into
--     `work_mem x hnsw.scan_mem_multiplier`; a 768-dim halfvec element costs
--     ~2 KB, so at a large corpus the default 1 x 4 MB budget runs out after
--     roughly two thousand tuples and the scan stops with the answer unfound.
--     At THIS corpus (2000 rows, ~3 MB) the whole index fits in the default
--     budget, so the multiplier-1 and multiplier-8 arms measure the same thing;
--     the default-memory arm is a control that pins the multiplier as headroom
--     for production scale, not a second failure mode here. See ADR-0016;
--   * no id from the other tenant comes back — checked from a session scoped to
--     THAT tenant, so RLS cannot hide a leak from the assertion.
--
-- Queries are the cluster axes `e_m`, so the exact top-10 is the ten tenant-C
-- chunks of cluster m at distances 0.0072…0.0721 — unambiguous under halfvec's
-- ~1e-4 precision (see ann_corpus.sql for why uniform random vectors cannot be
-- used, and why C and D share a 2-D subspace per cluster).
--
-- `enable_sort = off` during the ANN phases: at 2000 rows Postgres would rather
-- sort the filtered set exactly than walk the index, which measures nothing
-- about pgvector. Forcing the ordering to come from the index is what puts the
-- filtered-scan behaviour under test; production reaches the same plan by scale.
--
-- MUST be run as `app_user` (NOBYPASSRLS), not as the owner: a superuser
-- bypasses RLS whatever FORCE says, which would measure an UNFILTERED scan and
-- report a recall production never gets. The file asserts the role is neither
-- superuser nor BYPASSRLS, and that RLS really is biting, before measuring.
\set ON_ERROR_STOP on

DO $test$
DECLARE
  tenant_c   constant uuid := '33333333-0000-4000-8000-00000000000c';
  tenant_d   constant uuid := '44444444-0000-4000-8000-00000000000d';
  user_c     constant uuid := '33333333-0000-4000-8000-0000000000c1';
  expected_c constant int  := 200;  -- 20 documents x 10 chunks, all readable
  clusters   constant int  := 20;
  k          constant int  := 10;
  query_runs constant int  := 5;
  candidate_multiplier constant int := 4; -- pinned to retrieval policy by ann.test.ts
  dims       constant int  := 768;  -- §6.1 halfvec(768)

  failures   text[]   := '{}';
  principals text[]   := ARRAY['user:' || user_c::text, 'role:admin'];
  ann_sql    text;
  raw_sql    text;
  ann_raw    uuid[];
  recall_raw numeric := 0;
  raw_inversions int := 0;
  inversions int;
  plan_text  text;
  vec        text;
  ext        text;
  rec        record;
  prow       record;
  role_flags record;
  exact_ids  uuid[];
  ann_off    uuid[];
  ann_on     uuid[];
  ann_mem    uuid[];
  recall_on  numeric := 0;
  recall_off numeric := 0;
  recall_mem numeric := 0;
  rows_off   int     := 0;
  rows_mem   int     := 0;
  cluster    int;
  overlap    int;
  leaked     int;
  n          bigint;
  run        int;
BEGIN
  -- 0. This measurement is only meaningful for a role RLS actually applies to.
  SELECT rolname, rolsuper, rolbypassrls INTO role_flags
    FROM pg_roles WHERE rolname = current_user;
  IF role_flags.rolsuper OR role_flags.rolbypassrls THEN
    RAISE EXCEPTION 'ANN RECALL: % bypasses RLS (superuser=%, bypassrls=%) — run this as app_user',
      role_flags.rolname, role_flags.rolsuper, role_flags.rolbypassrls;
  END IF;

  -- 1. Iterative scans need pgvector 0.8.0+ (§6.1 pins "pgvector >= 0.8"). The
  --    adapter swallows an unknown-GUC error on purpose, so nothing else would
  --    tell us the mechanism silently stopped existing.
  SELECT split_part(extversion, '-', 1) INTO ext
    FROM pg_extension WHERE extname = 'vector';
  IF ext IS NULL THEN
    RAISE EXCEPTION 'ANN RECALL: the vector extension is not installed';
  END IF;
  IF (string_to_array(ext, '.')::numeric[])[1:2] < ARRAY[0, 8]::numeric[] THEN
    RAISE EXCEPTION 'ANN RECALL: pgvector % has no hnsw.iterative_scan (need 0.8.0+)', ext;
  END IF;

  PERFORM set_config('app.tenant_id', tenant_c::text, false);

  -- 2. Prove RLS is filtering this session: the corpus has 2000 chunks and the
  --    querying tenant may see 200 of them.
  SELECT count(*) INTO n FROM chunks;
  IF n <> expected_c THEN
    RAISE EXCEPTION 'ANN RECALL: % sees % chunks while scoped to tenant C, expected % — RLS is not filtering, so nothing below measures a FILTERED ANN scan',
      current_user, n, expected_c;
  END IF;

  -- 3. Inner production index query. Keep every authorization predicate here.
  raw_sql := $q$
    SELECT c.id
      FROM chunks c
      JOIN documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id
     WHERE c.tenant_id = $1
       AND c.is_active
       AND c.embedding IS NOT NULL
       AND d.deleted_at IS NULL
       AND NOT ('injection_suspected' = ANY(c.flags))
       AND (d.visibility = 'tenant'
            OR EXISTS (SELECT 1 FROM document_acl a
                        WHERE a.document_id = d.id
                          AND a.tenant_id = c.tenant_id
                          AND (a.principal_type || ':' || a.principal_id) = ANY($2)))
     ORDER BY c.embedding <=> $3::halfvec
     LIMIT $4
  $q$;
  -- Relaxed scans do NOT guarantee distance order. Overfetch only a bounded
  -- pool, materialize it, and re-sort BEFORE cutting to k (ADR-0018).
  ann_sql := 'WITH relaxed_candidates AS MATERIALIZED (' ||
    replace(replace(raw_sql, 'SELECT c.id',
      'SELECT c.id, c.embedding <=> $3::halfvec AS distance'),
      'LIMIT $4', format('LIMIT ($4 * %s)', candidate_multiplier)) ||
    ') SELECT id FROM relaxed_candidates ORDER BY distance + 0, id LIMIT $4';

  FOR run IN 1..query_runs LOOP
    cluster := 1 + ((run * 7) % clusters);
    SELECT '[' || string_agg(CASE WHEN ord = cluster THEN '1' ELSE '0' END,
                             ',' ORDER BY ord) || ']'
      INTO vec FROM generate_series(1, dims) ord;

    -- 3a. Ground truth: brute force, no index at all.
    EXECUTE 'SET enable_indexscan = off';
    EXECUTE 'SET enable_bitmapscan = off';
    EXECUTE 'SET enable_seqscan = on';
    EXECUTE 'SET enable_sort = on';
    exact_ids := '{}'::uuid[];
    FOR rec IN EXECUTE ann_sql USING tenant_c, principals, vec, k LOOP
      exact_ids := exact_ids || rec.id;
    END LOOP;

    -- 3b. ANN with pgvector's defaults (iterative scan off). Index scans must be
    --     switched back ON here: the brute-force step above turned them off, and
    --     leaving them off silently measures an exact sort instead.
    EXECUTE 'SET enable_indexscan = on';
    EXECUTE 'SET enable_bitmapscan = on';
    EXECUTE 'SET enable_seqscan = off';
    -- The ordering must come from the vector index, not from a Sort over the
    -- filtered rows: at this table size the planner prefers the Sort.
    EXECUTE 'SET enable_sort = off';
    EXECUTE 'SET hnsw.ef_search = 40';
    EXECUTE 'SET hnsw.scan_mem_multiplier = 1';
    EXECUTE 'SET hnsw.iterative_scan = off';
    ann_off := '{}'::uuid[];
    FOR rec IN EXECUTE ann_sql USING tenant_c, principals, vec, k LOOP
      ann_off := ann_off || rec.id;
    END LOOP;

    -- 3c. Iterative scan ON at the DEFAULT memory budget — a control. At this
    --     corpus size the whole index fits in 1 x work_mem, so this measures the
    --     same recall as the production arm; the assertion below only requires
    --     that raising the multiplier never makes it worse (see ADR-0016).
    EXECUTE 'SET hnsw.iterative_scan = relaxed_order';
    ann_mem := '{}'::uuid[];
    FOR rec IN EXECUTE ann_sql USING tenant_c, principals, vec, k LOOP
      ann_mem := ann_mem || rec.id;
    END LOOP;

    -- 3d. … and as production runs it (adapter sets the same two GUCs).
    EXECUTE 'SET hnsw.scan_mem_multiplier = 8';
    ann_on := '{}'::uuid[];
    FOR rec IN EXECUTE ann_sql USING tenant_c, principals, vec, k LOOP
      ann_on := ann_on || rec.id;
    END LOOP;

    -- Uncorrected relaxed LIMIT-k control on THIS SAME index, not a new build.
    ann_raw := '{}'::uuid[];
    FOR rec IN EXECUTE raw_sql USING tenant_c, principals, vec, k LOOP
      ann_raw := ann_raw || rec.id;
    END LOOP;
    SELECT count(*) INTO overlap
      FROM unnest(ann_raw) a(id) JOIN unnest(exact_ids) e(id) ON a.id = e.id;
    recall_raw := recall_raw + (overlap::numeric / k);
    SELECT count(*) INTO inversions FROM (
      SELECT c.embedding <=> vec::halfvec AS distance,
             lag(c.embedding <=> vec::halfvec) OVER (ORDER BY a.ord) AS previous
      FROM unnest(ann_raw) WITH ORDINALITY a(id, ord)
      JOIN chunks c ON c.id = a.id
    ) ordered WHERE distance < previous;
    raw_inversions := raw_inversions + inversions;
    SELECT count(*) INTO inversions FROM (
      SELECT c.embedding <=> vec::halfvec AS distance,
             lag(c.embedding <=> vec::halfvec) OVER (ORDER BY a.ord) AS previous
      FROM unnest(ann_on) WITH ORDINALITY a(id, ord)
      JOIN chunks c ON c.id = a.id
    ) ordered WHERE distance < previous;
    IF inversions <> 0 THEN
      failures := failures || format('query %s: corrected ANN result is not distance-ordered', run);
    END IF;

    -- The plan must be the index path, or these numbers mean nothing.
    IF run = 1 THEN
      plan_text := '';
      FOR prow IN EXECUTE 'EXPLAIN (FORMAT TEXT) ' || ann_sql
                  USING tenant_c, principals, vec, k LOOP
        -- Only the plan node lines: the Sort Key line would embed all 768
        -- components of the query vector in any error message.
        IF length(prow."QUERY PLAN") < 200 THEN
          plan_text := plan_text || prow."QUERY PLAN" || ' ';
        END IF;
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
    rows_off := rows_off + cardinality(ann_off);
    rows_mem := rows_mem + cardinality(ann_mem);

    SELECT count(*) INTO overlap
      FROM unnest(ann_on) a(id) JOIN unnest(exact_ids) e(id) ON a.id = e.id;
    recall_on := recall_on + (overlap::numeric / k);
    SELECT count(*) INTO overlap
      FROM unnest(ann_mem) a(id) JOIN unnest(exact_ids) e(id) ON a.id = e.id;
    recall_mem := recall_mem + (overlap::numeric / k);
    SELECT count(*) INTO overlap
      FROM unnest(ann_off) a(id) JOIN unnest(exact_ids) e(id) ON a.id = e.id;
    recall_off := recall_off + (overlap::numeric / k);

    -- 3d. Cross-tenant leakage through the index path. Checked while scoped to
    --     tenant D — the one session in which a leaked id would be visible.
    PERFORM set_config('app.tenant_id', tenant_d::text, false);
    SELECT count(*) INTO leaked FROM chunks
     WHERE id = ANY(ann_on) OR id = ANY(ann_off) OR id = ANY(ann_mem) OR id = ANY(ann_raw);
    IF leaked <> 0 THEN
      failures := failures || format('query %s: %s tenant-D chunk ids came back through the ANN index path',
        run, leaked);
    END IF;
    PERFORM set_config('app.tenant_id', tenant_c::text, false);
  END LOOP;

  recall_on  := recall_on  / query_runs;
  recall_raw := recall_raw / query_runs;
  recall_off := recall_off / query_runs;
  recall_mem := recall_mem / query_runs;

  IF recall_on < 0.8 THEN
    failures := failures || format('recall@%s with hnsw.iterative_scan = relaxed_order is %s, need >= 0.8',
      k, round(recall_on, 3));
  END IF;
  IF recall_on <= recall_off THEN
    failures := failures || format(
      'iterative_scan did not improve recall (%s with, %s without) — the corpus is not exercising the filtered-scan failure mode at all',
      round(recall_on, 3), round(recall_off, 3));
  END IF;
  IF recall_on < recall_mem THEN
    failures := failures || format(
      'a larger scan_mem_multiplier made recall worse: %s at 8 vs %s at the default 1',
      round(recall_on, 3), round(recall_mem, 3));
  END IF;
  IF rows_off >= query_runs * k THEN
    failures := failures || format(
      'the scan without iterative_scan returned all %s rows anyway, so it was never starved by the tenant filter',
      rows_off);
  END IF;

  EXECUTE 'RESET enable_seqscan';
  EXECUTE 'RESET enable_sort';
  EXECUTE 'RESET enable_indexscan';
  EXECUTE 'RESET enable_bitmapscan';
  EXECUTE 'RESET hnsw.ef_search';
  EXECUTE 'RESET hnsw.scan_mem_multiplier';
  EXECUTE 'RESET hnsw.iterative_scan';
  PERFORM set_config('app.tenant_id', '', false);

  RAISE NOTICE 'filtered ANN recall@% over % queries (tenant C owns % of 2000 chunks, pgvector %): iterative_scan off = % (avg % rows), relaxed_order at default memory = % (avg % rows), production (multiplier 8) = %',
    k, query_runs, expected_c, ext, round(recall_off, 3),
    round(rows_off::numeric / query_runs, 1), round(recall_mem, 3),
    round(rows_mem::numeric / query_runs, 1), round(recall_on, 3);

  RAISE NOTICE 'filtered ANN raw relaxed LIMIT-k control: recall = %, distance inversions = %; corrected candidate multiplier = % (threshold unchanged: >= 0.800)',
    round(recall_raw, 3), raw_inversions, candidate_multiplier;

  IF cardinality(failures) > 0 THEN
    RAISE EXCEPTION 'FILTERED ANN RECALL FAILED: %', array_to_string(failures, ' | ');
  END IF;
END $test$;

SELECT 'filtered ANN recall: ALL OK' AS result;
