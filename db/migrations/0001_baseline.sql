-- 0001_baseline.sql — core schema (agent.md §6.1) + tenant RLS (§12.3).
-- Idempotent: safe to re-run.
BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;

-- ---------------------------------------------------------------------------
-- Tenancy & identity
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  plan_id       text NOT NULL DEFAULT 'free',
  status        text NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','suspended','deleted')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz
);

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  email         text NOT NULL,
  role          text NOT NULL DEFAULT 'member'
                CHECK (role IN ('owner','admin','member','viewer','reviewer')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

-- ---------------------------------------------------------------------------
-- Documents, versions, ACL
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  title           text NOT NULL,
  mime_type       text NOT NULL,
  language        text NOT NULL DEFAULT 'en',
  visibility      text NOT NULL DEFAULT 'private',
  acl_users       uuid[] NOT NULL DEFAULT '{}',
  acl_roles       text[] NOT NULL DEFAULT '{}',
  acl_all_users   boolean NOT NULL DEFAULT false,
  current_version int NOT NULL DEFAULT 0,
  status          text NOT NULL DEFAULT 'uploaded'
                  CHECK (status IN ('uploaded','processing','searchable','failed','deleted')),
  r2_key          text NOT NULL,
  size_bytes      bigint NOT NULL DEFAULT 0,
  checksum_sha256 text,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz
);

CREATE TABLE IF NOT EXISTS document_versions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id  uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  version      int NOT NULL,
  status       text NOT NULL DEFAULT 'processing'
               CHECK (status IN ('processing','searchable','failed','deleted')),
  r2_prefix    text NOT NULL,
  checksum     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version)
);

CREATE TABLE IF NOT EXISTS document_acl (
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  principal   text NOT NULL,               -- user:{id} | role:{name} | all
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, principal)
);

-- ---------------------------------------------------------------------------
-- Vector spaces & chunks (agent.md §8.1/§8.2: pgvector halfvec 768 + tsvector)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS embedding_spaces (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  model      text NOT NULL,
  dims       int NOT NULL DEFAULT 768,
  status     text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, model, dims)
);

CREATE TABLE IF NOT EXISTS chunks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id    uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  version_id     uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  space_id       uuid REFERENCES embedding_spaces(id),
  ordinal        int NOT NULL,
  text           text NOT NULL,
  -- Generated TSVECTOR column so BM25 needs no separate cluster (ADR-0005,
  -- fallback mode). If the LakebaseBm25 spike wins, this stays for the
  -- portable path and the adapter switches underneath.
  tsv            tsvector GENERATED ALWAYS AS (
                   setweight(to_tsvector('simple', coalesce(text, '')), 'A')
                 ) STORED,
  embedding      vector(768),               -- halfvec variant chosen at runtime
  token_count    int NOT NULL DEFAULT 0,
  metadata       jsonb NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id, ordinal)
);

CREATE INDEX IF NOT EXISTS chunks_embedding_idx
  ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS chunks_tenant_idx ON chunks (tenant_id);
CREATE INDEX IF NOT EXISTS chunks_document_idx ON chunks (document_id);
CREATE INDEX IF NOT EXISTS chunks_tsv_idx ON chunks USING gin (tsv);

-- ---------------------------------------------------------------------------
-- Entities (Neon projection of graph entities; Neo4j is rebuildable, §6.2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS entities (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL,
  type       text NOT NULL,
  canonical_id uuid REFERENCES entities(id),
  metadata   jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name, type)
);

-- ---------------------------------------------------------------------------
-- Ingestion jobs (checkpointed pipeline state; the queue is NOT the source
-- of truth, agent.md §4.6)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ingestion_jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  document_id   uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id    uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  kind          text NOT NULL DEFAULT 'ingest'
                CHECK (kind IN ('ingest','graph_rebuild','graph_retry')),
  stage         text NOT NULL DEFAULT 'fetch'
                CHECK (stage IN ('fetch','parse','chunk','scan','embed','index',
                                 'extract','resolve','graph','finalize','failed')),
  status        text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued','running','searchable','done','failed')),
  attempts      int NOT NULL DEFAULT 0,
  error         text,
  started_at    timestamptz,
  finished_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Conversations, messages, agent runs & steps (agent.md §9)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  created_by uuid NOT NULL REFERENCES users(id),
  title      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE TABLE IF NOT EXISTS messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  role            text NOT NULL CHECK (role IN ('user','assistant','system','tool')),
  content         text NOT NULL,
  citations       jsonb NOT NULL DEFAULT '[]',
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  state           text NOT NULL DEFAULT 'ROUTE'
                  CHECK (state IN ('ROUTE','RETRIEVE','GRADE','SYNTHESIZE','VERIFY','DONE','FAILED')),
  question        text NOT NULL,
  answer          text,
  abstained       boolean NOT NULL DEFAULT false,
  steps_used      int NOT NULL DEFAULT 0,
  llm_calls       int NOT NULL DEFAULT 0,
  retrieval_rounds int NOT NULL DEFAULT 0,
  cost_usd        numeric(12,6) NOT NULL DEFAULT 0,
  latency_ms      int,
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz
);

CREATE TABLE IF NOT EXISTS agent_steps (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  seq         int NOT NULL,
  kind        text NOT NULL,          -- route|retrieve|grade|synthesize|verify|tool
  input_sha   text,                   -- hashes only: never raw prompts at INFO
  output_sha  text,
  duration_ms int,
  tokens_in   int NOT NULL DEFAULT 0,
  tokens_out  int NOT NULL DEFAULT 0,
  cost_usd    numeric(12,6) NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Usage & budget metering (agent.md §14: every paid call metered)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS usage_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  user_id      uuid REFERENCES users(id),
  run_id       uuid REFERENCES agent_runs(id),
  kind         text NOT NULL,          -- llm|embed|rerank|storage|search|queue
  model        text,
  units        numeric(18,6) NOT NULL DEFAULT 0,
  cost_usd     numeric(12,6) NOT NULL DEFAULT 0,
  idempotency_key text,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, kind, idempotency_key)
);

CREATE TABLE IF NOT EXISTS plans (
  id               text PRIMARY KEY,
  name             text NOT NULL,
  limits           jsonb NOT NULL DEFAULT '{}',
  monthly_price_usd numeric(12,2) NOT NULL DEFAULT 0,
  active           boolean NOT NULL DEFAULT true
);

-- ---------------------------------------------------------------------------
-- Guardrails, approvals, review, outbox, feedback, audit, cache (§10/§12)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS guardrail_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  run_id      uuid REFERENCES agent_runs(id),
  tier        int NOT NULL,
  rule        text NOT NULL,
  decision    text NOT NULL,           -- allow|block|escalate|redact
  input_sha   text,                    -- never raw text/prompt at INFO (§10.4)
  detail      jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS approvals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  run_id        uuid REFERENCES agent_runs(id),
  requested_by  uuid NOT NULL REFERENCES users(id),
  action        text NOT NULL,          -- send_email|ingest_document|delete_document|…
  tier          text NOT NULL,          -- T0..T3 (policies/hitl.yaml)
  payload_sha256 text NOT NULL,         -- checked before execution (§9.3)
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','rejected','expired','executed')),
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  expires_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_outbox (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  approval_id   uuid REFERENCES approvals(id),
  to_address    text NOT NULL,
  subject       text NOT NULL,
  body_sha256   text NOT NULL,          -- content lives in R2/Resend, not here
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','sent','failed','cancelled')),
  provider_id   text,
  attempts      int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  sent_at       timestamptz
);

CREATE TABLE IF NOT EXISTS review_queue (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  item_type    text NOT NULL,           -- chunk|entity|answer|extraction
  item_id      text NOT NULL,
  reason       text NOT NULL,
  status       text NOT NULL DEFAULT 'open'
               CHECK (status IN ('open','resolved','dismissed')),
  resolved_by  uuid REFERENCES users(id),
  resolution   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz
);

CREATE TABLE IF NOT EXISTS answer_feedback (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  run_id     uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  user_id    uuid REFERENCES users(id),
  rating     int CHECK (rating BETWEEN -1 AND 1),
  comment    text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  actor_id    uuid,
  action      text NOT NULL,
  target_type text,
  target_id   text,
  detail      jsonb NOT NULL DEFAULT '{}',
  ip_hash     text,                     -- hashed, never raw
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS llm_cache (
  key        text PRIMARY KEY,          -- tenant-scoped key: tenant:{id}:{sha256}
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  response   jsonb NOT NULL,
  model      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz
);

-- ---------------------------------------------------------------------------
-- Row Level Security (agent.md §12.3): tenant_id = current_setting('app.tenant_id')
-- App sets `SET LOCAL app.tenant_id = '<uuid>'` per transaction.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  tenant_tables text[] := ARRAY[
    'users','documents','document_versions','document_acl','embedding_spaces',
    'chunks','entities','ingestion_jobs','conversations','messages','agent_runs',
    'agent_steps','usage_events','guardrail_events','approvals','email_outbox',
    'review_queue','answer_feedback','audit_log','llm_cache'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation'
    ) THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id::text = current_setting(''app.tenant_id'', true))
         WITH CHECK (tenant_id::text = current_setting(''app.tenant_id'', true))',
        t
      );
    END IF;
  END LOOP;
END $$;

COMMIT;
