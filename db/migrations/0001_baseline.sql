-- 0001_baseline.sql — full Neon schema per agent.md §6.1 + tenant RLS (§12.3).
--
-- Idempotent (safe to re-run). Forward-only: never edit an applied migration;
-- this file was rewritten to match §6.1 exactly *before* any database existed.
--
-- Rules enforced here:
--   * every tenant-scoped table has tenant_id + RLS (§12.3 rule 1)
--   * RLS predicate is fail-closed: current_setting('app.tenant_id', true)
--   * app role has NO BYPASSRLS (§12.3 rule 1)
--   * usage_events and audit_log are append-only (§12.4)
--   * vectors are halfvec(768) to fit Neon Free storage (§6.1)
BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;      -- pgvector >= 0.8 (halfvec + HNSW)
CREATE EXTENSION IF NOT EXISTS pg_trgm;     -- entity alias matching (§6.1)
CREATE EXTENSION IF NOT EXISTS pgcrypto;    -- gen_random_uuid()

-- ===========================================================================
-- Tenancy & identity (§6.1)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS tenants (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_org_id  text UNIQUE,                  -- auth-provider org id
  name             text NOT NULL,
  plan             text NOT NULL DEFAULT 'free', -- mirrors policies/plans.yaml
  status           text NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active','suspended','deleted')),
  corpus_version   bigint NOT NULL DEFAULT 0,    -- bumped on ingest/delete (§8.5)
  settings         jsonb NOT NULL DEFAULT '{}',  -- e.g. entity-ontology override
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  external_user_id text,                         -- mirrored from auth provider
  email            text NOT NULL,
  role             text NOT NULL DEFAULT 'member'
                   CHECK (role IN ('owner','admin','member','viewer','reviewer')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

-- Global (non-tenant) reference tables: plans mirrors policies/plans.yaml,
-- embedding_spaces records the vector contract. RLS is enabled with a
-- read-only policy; the app role cannot write them (§6.1, §12.4).
CREATE TABLE IF NOT EXISTS plans (
  id         text PRIMARY KEY,
  name       text NOT NULL,
  limits     jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS embedding_spaces (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider   text NOT NULL,
  model      text NOT NULL,
  dims       int NOT NULL DEFAULT 768,
  task_doc   text NOT NULL,           -- e.g. RETRIEVAL_DOCUMENT
  task_query text NOT NULL,           -- e.g. RETRIEVAL_QUERY
  normalized boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model, dims, task_doc, task_query)
);

-- ===========================================================================
-- Documents, versions, ACL (§6.1)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title              text NOT NULL,
  mime_type          text NOT NULL DEFAULT 'application/pdf',
  language           text NOT NULL DEFAULT 'en',
  visibility         text NOT NULL DEFAULT 'tenant'
                     CHECK (visibility IN ('tenant','restricted')),
  current_version_id uuid,            -- FK added below (circular with versions)
  status             text NOT NULL DEFAULT 'pending_upload'
                     CHECK (status IN ('pending_upload','uploaded','processing',
                                       'searchable','ready','failed','deleted')),
  created_by         uuid REFERENCES users(id),
  deleted_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS document_versions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id        uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  version            int NOT NULL,
  r2_key             text NOT NULL,          -- tenants/{t}/documents/{d}/v{n}/original.pdf
  sha256             text NOT NULL,
  size_bytes         bigint NOT NULL DEFAULT 0,
  page_count         int,
  status             text NOT NULL DEFAULT 'pending_upload'
                     CHECK (status IN ('pending_upload','uploaded','processing',
                                       'searchable','ready','failed','deleted')),
  is_current         boolean NOT NULL DEFAULT false,
  parse_report       jsonb NOT NULL DEFAULT '{}',
  embedding_space_id uuid REFERENCES embedding_spaces(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS documents_current_version_fk;
ALTER TABLE documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES document_versions(id)
  ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS document_acl (
  document_id    uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  principal_type text NOT NULL CHECK (principal_type IN ('user','role')),
  principal_id   text NOT NULL,           -- user uuid or role name
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, principal_type, principal_id)
);

-- ===========================================================================
-- Chunks & entities (§6.1) — halfvec(768), generated tsvector, quarantine flags
-- ===========================================================================
CREATE TABLE IF NOT EXISTS chunks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id        uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id         uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  ordinal            int NOT NULL,
  page_start         int,
  page_end           int,
  section_path       text,
  text               text NOT NULL,
  token_count        int NOT NULL DEFAULT 0,
  content_hash       text NOT NULL,       -- reuse embeddings across versions (§7.2.3)
  embedding          halfvec(768),
  embedding_space_id uuid REFERENCES embedding_spaces(id),
  is_active          boolean NOT NULL DEFAULT true,
  flags              text[] NOT NULL DEFAULT '{}',  -- e.g. injection_suspected (§10.4)
  -- BM25 fallback leg (§8.2 TsvectorAdapter): generated so it cannot drift.
  tsv                tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id, ordinal)
);

CREATE TABLE IF NOT EXISTS entities (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  type               text NOT NULL,
  canonical_name     text NOT NULL,
  name_norm          text NOT NULL,
  aliases            text[] NOT NULL DEFAULT '{}',
  description        text,
  embedding          halfvec(768),
  embedding_space_id uuid REFERENCES embedding_spaces(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, type, name_norm)
);

-- Vector indexes: HNSW halfvec_cosine_ops (m=16, ef_construction=64) per §6.1.
CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw
  ON chunks USING hnsw (embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);
CREATE INDEX IF NOT EXISTS chunks_tsv_gin ON chunks USING gin (tsv);
CREATE INDEX IF NOT EXISTS chunks_tenant_doc_active
  ON chunks (tenant_id, document_id, is_active);
CREATE INDEX IF NOT EXISTS chunks_version ON chunks (version_id);
CREATE INDEX IF NOT EXISTS chunks_content_hash ON chunks (tenant_id, content_hash);
CREATE INDEX IF NOT EXISTS entities_embedding_hnsw
  ON entities USING hnsw (embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);
CREATE INDEX IF NOT EXISTS entities_tenant_type_norm
  ON entities (tenant_id, type, name_norm);
CREATE INDEX IF NOT EXISTS entities_name_trgm
  ON entities USING gin (canonical_name gin_trgm_ops);

-- ===========================================================================
-- Ingestion jobs (§6.1, §7.1) — Neon is the source of truth for progress
-- ===========================================================================
CREATE TABLE IF NOT EXISTS ingestion_jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  version_id    uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  kind          text NOT NULL DEFAULT 'ingest'
                CHECK (kind IN ('ingest','graph_rebuild','graph_retry')),
  stage         text NOT NULL DEFAULT 'fetch'
                CHECK (stage IN ('fetch','parse','chunk','scan','embed','index',
                                 'extract','resolve','graph','finalize','failed')),
  status        text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','running','searchable','done','failed')),
  attempts      int NOT NULL DEFAULT 0,
  error_code    text,                    -- typed codes (§7.4)
  error_detail  text,
  locked_until  timestamptz,             -- worker heartbeat / lease
  started_at    timestamptz,
  finished_at   timestamptz,
  stats         jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ingestion_jobs_stale
  ON ingestion_jobs (status, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS ingestion_jobs_version ON ingestion_jobs (version_id);

-- ===========================================================================
-- Conversations, messages, agent runs/steps (§6.1)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    uuid REFERENCES users(id),
  title      text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user','assistant','system','tool')),
  content         text NOT NULL,
  citations       jsonb NOT NULL DEFAULT '[]',
  run_id          uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id         uuid REFERENCES users(id),
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  route           text,                  -- chitchat|lookup|relational|global
  status          text NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running','done','abstained','failed')),
  steps           int NOT NULL DEFAULT 0,
  llm_calls       int NOT NULL DEFAULT 0,
  tokens_in       int NOT NULL DEFAULT 0,
  tokens_out      int NOT NULL DEFAULT 0,
  cost_micro_usd  bigint NOT NULL DEFAULT 0,
  latency_ms      int,
  degraded        text[] NOT NULL DEFAULT '{}',
  prompt_version  text,
  error_code      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_run_fk;
ALTER TABLE messages
  ADD CONSTRAINT messages_run_fk FOREIGN KEY (run_id)
  REFERENCES agent_runs(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS agent_steps (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id     uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idx        int NOT NULL,
  kind       text NOT NULL,      -- route|retrieve|grade|synthesize|verify|tool
  latency_ms int,
  summary    jsonb NOT NULL DEFAULT '{}',   -- metadata only, never raw text
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, idx)
);

-- ===========================================================================
-- Metering & guardrails (§6.1, §14.3) — append-only
-- ===========================================================================
CREATE TABLE IF NOT EXISTS usage_events (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id               uuid,
  run_id                uuid,
  ts                    timestamptz NOT NULL DEFAULT now(),
  kind                  text NOT NULL
                        CHECK (kind IN ('llm','embedding','rerank','guard',
                                        'email','storage','queue')),
  provider              text,
  model                 text,
  input_tokens          int NOT NULL DEFAULT 0,
  output_tokens         int NOT NULL DEFAULT 0,
  units                 numeric(18,6) NOT NULL DEFAULT 0,
  unit_price_snapshot   jsonb NOT NULL DEFAULT '{}',  -- from policies/prices.yaml
  cost_micro_usd        bigint NOT NULL DEFAULT 0,    -- integer micro-dollars
  cached                boolean NOT NULL DEFAULT false,
  meta                  jsonb NOT NULL DEFAULT '{}',
  -- Idempotency for at-least-once queue delivery (§4.6): consumers insert with
  -- ON CONFLICT (event_id) DO NOTHING.
  event_id              text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id)
);

CREATE INDEX IF NOT EXISTS usage_events_tenant_ts ON usage_events (tenant_id, ts);
CREATE INDEX IF NOT EXISTS usage_events_run ON usage_events (run_id);

CREATE TABLE IF NOT EXISTS guardrail_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id     uuid,
  stage      text NOT NULL,
  guard_id   text NOT NULL,
  verdict    text NOT NULL CHECK (verdict IN ('allow','flag','redact','block','escalate')),
  score      double precision,
  reasons    jsonb NOT NULL DEFAULT '[]',   -- no raw content (§10.4)
  latency_ms int,
  at         timestamptz NOT NULL DEFAULT now()
);

-- ===========================================================================
-- Approvals, email, review, feedback, audit, cache (§6.1)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS approvals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind             text NOT NULL,
  tier             text NOT NULL CHECK (tier IN ('T0','T1','T2','T3')),
  payload          jsonb NOT NULL DEFAULT '{}',
  payload_sha256   text NOT NULL,
  status           text NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','approved','rejected','expired',
                                     'cancelled','executed','failed')),
  requested_by     uuid REFERENCES users(id),
  requested_run_id uuid,
  required_roles   text[] NOT NULL DEFAULT '{}',
  second_approver  boolean NOT NULL DEFAULT false,
  decided_by       uuid REFERENCES users(id),
  decided_at       timestamptz,
  expires_at       timestamptz,
  executed_at      timestamptz,
  result           jsonb NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_outbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  created_by      uuid REFERENCES users(id),
  approval_id     uuid REFERENCES approvals(id),
  to_addrs        text[] NOT NULL DEFAULT '{}',
  subject         text NOT NULL DEFAULT '',
  body_html       text,
  body_text       text,
  status          text NOT NULL DEFAULT 'drafted'
                  CHECK (status IN ('drafted','pending_approval','approved','rejected',
                                    'sending','sent','delivered','bounced',
                                    'complained','failed')),
  resend_id       text,
  idempotency_key text NOT NULL UNIQUE,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS review_queue (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id      uuid,
  message_id  uuid REFERENCES messages(id) ON DELETE SET NULL,
  reason      text NOT NULL
              CHECK (reason IN ('low_confidence','guard_flag','user_feedback','sampled')),
  status      text NOT NULL DEFAULT 'open'
              CHECK (status IN ('open','claimed','resolved','dismissed')),
  reviewer_id uuid REFERENCES users(id),
  verdict     text,
  correction  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE TABLE IF NOT EXISTS answer_feedback (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  message_id uuid REFERENCES messages(id) ON DELETE CASCADE,
  user_id    uuid REFERENCES users(id),
  rating     smallint CHECK (rating BETWEEN -1 AND 1),
  comment    text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor       text,
  action      text NOT NULL,
  target_type text,
  target_id   text,
  meta        jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_tenant_at ON audit_log (tenant_id, at);

CREATE TABLE IF NOT EXISTS llm_cache (
  key        text PRIMARY KEY,             -- tenant-scoped (§8.5, §12.3 rule 5)
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  response   jsonb NOT NULL,
  model      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ===========================================================================
-- Row Level Security (§12.3 rule 1)
--   predicate: tenant_id = current_setting('app.tenant_id', true)::uuid
--   missing_ok => NULL when unset => zero rows visible (fail closed)
-- ===========================================================================
DO $$
DECLARE
  t text;
  tenant_tables text[] := ARRAY[
    'users','documents','document_versions','document_acl','chunks','entities',
    'ingestion_jobs','conversations','messages','agent_runs','agent_steps',
    'usage_events','guardrail_events','approvals','email_outbox','review_queue',
    'answer_feedback','audit_log','llm_cache'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I
           USING (tenant_id = current_setting(''app.tenant_id'', true)::uuid)
           WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true)::uuid)',
        t);
    END IF;
  END LOOP;
END $$;

-- Global reference tables: readable, never writable by the app role.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['plans','embedding_spaces'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'global_read') THEN
      EXECUTE format('CREATE POLICY global_read ON %I FOR SELECT USING (true)', t);
    END IF;
  END LOOP;
END $$;

-- tenants: a tenant may read/update only its own row.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'tenants' AND policyname = 'tenant_isolation') THEN
    CREATE POLICY tenant_isolation ON tenants
      USING (id = current_setting('app.tenant_id', true)::uuid)
      WITH CHECK (id = current_setting('app.tenant_id', true)::uuid);
  END IF;
END $$;

COMMIT;

-- ===========================================================================
-- Application role (§12.3 rule 1, §12.4)
--   * NOBYPASSRLS is explicit
--   * usage_events / audit_log are append-only (no UPDATE/DELETE)
-- Run as the database owner. Skipped silently if the role already exists.
-- ===========================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE
      PASSWORD 'change-me-in-ci-only';
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  users, documents, document_versions, document_acl, chunks, entities,
  ingestion_jobs, conversations, messages, agent_runs, agent_steps,
  guardrail_events, approvals, email_outbox, review_queue, answer_feedback,
  llm_cache TO app_user;
GRANT SELECT ON tenants, plans, embedding_spaces TO app_user;
GRANT UPDATE (corpus_version, settings) ON tenants TO app_user;
-- Append-only tables (§12.4): INSERT + SELECT only.
GRANT SELECT, INSERT ON usage_events, audit_log TO app_user;
REVOKE UPDATE, DELETE ON usage_events, audit_log FROM app_user;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO app_user;
