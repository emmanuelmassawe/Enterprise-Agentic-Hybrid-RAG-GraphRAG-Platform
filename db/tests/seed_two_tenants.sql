-- db/tests/seed_two_tenants.sql — two adversarial tenants for isolation tests.
-- Run as the DATABASE OWNER (not app_user): seeding must bypass RLS.
-- Deterministic UUIDs so assertions can name rows exactly.
-- Idempotent: DELETEs its own rows first.
BEGIN;

DELETE FROM entities    WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM chunks      WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM usage_events WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM audit_log   WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM ingestion_jobs WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM document_acl WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM document_versions WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM documents   WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM users       WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
DELETE FROM tenants     WHERE id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');

INSERT INTO tenants (id, external_org_id, name, plan, corpus_version) VALUES
  ('11111111-1111-4111-8111-111111111111', 'org_a', 'Tenant A', 'pro', 7),
  ('22222222-2222-4222-8222-222222222222', 'org_b', 'Tenant B', 'free', 3);

INSERT INTO users (id, tenant_id, external_user_id, email, role) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'user_a1', 'a1@tenant-a.test', 'admin'),
  ('aaaaaaaa-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'user_a2', 'a2@tenant-a.test', 'member'),
  ('bbbbbbbb-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222', 'user_b1', 'b1@tenant-b.test', 'admin');

INSERT INTO embedding_spaces (id, provider, model, dims, task_doc, task_query, normalized) VALUES
  ('cccccccc-0000-4000-8000-000000000001', 'gemini', 'text-embedding-001', 768,
   'RETRIEVAL_DOCUMENT', 'RETRIEVAL_QUERY', true)
ON CONFLICT (provider, model, dims, task_doc, task_query) DO NOTHING;

INSERT INTO documents (id, tenant_id, title, visibility, status, created_by) VALUES
  ('dddddddd-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'A public handbook', 'tenant', 'ready', 'aaaaaaaa-0000-4000-8000-000000000001'),
  ('dddddddd-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'A restricted payroll doc', 'restricted', 'ready', 'aaaaaaaa-0000-4000-8000-000000000001'),
  ('dddddddd-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 'B secret roadmap', 'tenant', 'ready', 'bbbbbbbb-0000-4000-8000-000000000001');

INSERT INTO document_versions (id, document_id, tenant_id, version, r2_key, sha256, size_bytes, status, is_current, embedding_space_id) VALUES
  ('eeeeeeee-0000-4000-8000-000000000001', 'dddddddd-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 1, 'tenants/A/documents/d1/v1/original.pdf', 'aa11', 1024, 'ready', true, 'cccccccc-0000-4000-8000-000000000001'),
  ('eeeeeeee-0000-4000-8000-000000000002', 'dddddddd-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 1, 'tenants/A/documents/d2/v1/original.pdf', 'aa22', 2048, 'ready', true, 'cccccccc-0000-4000-8000-000000000001'),
  ('eeeeeeee-0000-4000-8000-000000000003', 'dddddddd-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 1, 'tenants/B/documents/d3/v1/original.pdf', 'bb33', 4096, 'ready', true, 'cccccccc-0000-4000-8000-000000000001');

UPDATE documents SET current_version_id = 'eeeeeeee-0000-4000-8000-000000000001' WHERE id = 'dddddddd-0000-4000-8000-000000000001';
UPDATE documents SET current_version_id = 'eeeeeeee-0000-4000-8000-000000000002' WHERE id = 'dddddddd-0000-4000-8000-000000000002';
UPDATE documents SET current_version_id = 'eeeeeeee-0000-4000-8000-000000000003' WHERE id = 'dddddddd-0000-4000-8000-000000000003';

-- ACL: the restricted A document is visible to user a1 only.
INSERT INTO document_acl (document_id, tenant_id, principal_type, principal_id) VALUES
  ('dddddddd-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'user', 'aaaaaaaa-0000-4000-8000-000000000001');

INSERT INTO chunks (id, tenant_id, document_id, version_id, ordinal, text, token_count, content_hash, is_active, flags, embedding_space_id) VALUES
  ('ffffffff-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'dddddddd-0000-4000-8000-000000000001', 'eeeeeeee-0000-4000-8000-000000000001', 0, 'The refund window for the pro plan is thirty days.', 14, 'hash_a1', true, '{}', 'cccccccc-0000-4000-8000-000000000001'),
  ('ffffffff-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'dddddddd-0000-4000-8000-000000000002', 'eeeeeeee-0000-4000-8000-000000000002', 0, 'Payroll register for tenant A employees.', 8, 'hash_a2', true, '{}', 'cccccccc-0000-4000-8000-000000000001'),
  ('ffffffff-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 'dddddddd-0000-4000-8000-000000000003', 'eeeeeeee-0000-4000-8000-000000000003', 0, 'Tenant B secret roadmap: launch the refund window feature.', 12, 'hash_b1', true, '{}', 'cccccccc-0000-4000-8000-000000000001');

INSERT INTO ingestion_jobs (tenant_id, version_id, kind, stage, status) VALUES
  ('11111111-1111-4111-8111-111111111111', 'eeeeeeee-0000-4000-8000-000000000001', 'ingest', 'finalize', 'done'),
  ('22222222-2222-4222-8222-222222222222', 'eeeeeeee-0000-4000-8000-000000000003', 'ingest', 'finalize', 'done');

INSERT INTO usage_events (tenant_id, kind, provider, model, units, cost_micro_usd, event_id) VALUES
  ('11111111-1111-4111-8111-111111111111', 'embedding', 'gemini', 'text-embedding-001', 14, 5, 'evt_a_1'),
  ('22222222-2222-4222-8222-222222222222', 'embedding', 'gemini', 'text-embedding-001', 12, 5, 'evt_b_1');

-- Entities (§6.1). Both tenants own an entity with the SAME canonical name and
-- name_norm on purpose: an entity lookup that forgets the tenant predicate
-- merges them, which is exactly what rls_leakage.sql asserts against.
INSERT INTO entities (id, tenant_id, type, canonical_name, name_norm, aliases, description, embedding_space_id) VALUES
  ('abcdabcd-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'policy', 'Refund window', 'refund window', '{refunds,refund policy}', 'Pro plan refund terms', 'cccccccc-0000-4000-8000-000000000001'),
  ('abcdabcd-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'person', 'Aino Kimaro', 'aino kimaro', '{a. kimaro}', 'Tenant A support lead', 'cccccccc-0000-4000-8000-000000000001'),
  ('abcdabcd-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222', 'policy', 'Refund window', 'refund window', '{refunds}', 'Tenant B roadmap item', 'cccccccc-0000-4000-8000-000000000001');

-- Every seeded row carries the SAME 768-dim vector, so an ANN scan that forgets
-- the tenant predicate returns three rows instead of two. Writing them also
-- proves the HNSW halfvec_cosine_ops indexes accept inserts (§6.1).
UPDATE chunks   SET embedding = ('[' || rtrim(repeat('0.01,', 768), ',') || ']')::halfvec(768)
 WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
UPDATE entities SET embedding = ('[' || rtrim(repeat('0.01,', 768), ',') || ']')::halfvec(768)
 WHERE tenant_id IN ('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');

INSERT INTO audit_log (tenant_id, actor, action, target_type, target_id) VALUES
  ('11111111-1111-4111-8111-111111111111', 'user_a1', 'document.upload', 'document', 'dddddddd-0000-4000-8000-000000000001'),
  ('22222222-2222-4222-8222-222222222222', 'user_b1', 'document.upload', 'document', 'dddddddd-0000-4000-8000-000000000003');

COMMIT;
