-- db/tests/ann_corpus_drop.sql — remove the synthetic filtered-ANN corpus.
--
-- Run as the database OWNER (in CI the `postgres` superuser), which bypasses
-- RLS, so a single DELETE reaches every row of both fixture tenants. Cascades
-- take the users, documents, versions, ACL entries and chunks with it.
-- Idempotent: safe when nothing is there, and safe to run twice.
\set ON_ERROR_STOP on

DELETE FROM tenants
 WHERE id IN ('33333333-0000-4000-8000-00000000000c',
              '44444444-0000-4000-8000-00000000000d');

SELECT 'ann corpus: dropped' AS result;
