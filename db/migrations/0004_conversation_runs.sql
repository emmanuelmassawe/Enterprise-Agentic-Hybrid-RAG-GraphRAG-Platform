-- Durable Phase-3 admission/replay and run leases. Existing tables/RLS/grants
-- remain authoritative. No new text crosses a cache, queue, or audit log.
BEGIN;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS request_sha256 text;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS request_sha256 text;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS result jsonb;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS evidence_state jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS reserved_usage jsonb;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS usage_estimated boolean NOT NULL DEFAULT false;

-- Legacy rows have no active lease; they must not look live indefinitely.
UPDATE agent_runs SET status = 'failed', error_code = 'run_expired', usage_estimated = true
WHERE status = 'running' AND lease_expires_at IS NULL;
CREATE INDEX IF NOT EXISTS agent_runs_active_owner_idx
  ON agent_runs (tenant_id, user_id, lease_expires_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS conversations_owner_idx ON conversations (tenant_id, user_id, id);
CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages (tenant_id, conversation_id, created_at, id);

-- Named checks are replaced so the migration is safe to apply twice. Admission
-- uses deterministic IDs for keyed requests and a payload hash to reject reuse.
ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_request_sha256_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_request_sha256_check
  CHECK (request_sha256 IS NULL OR request_sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS agent_runs_request_sha256_check;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_request_sha256_check
  CHECK (request_sha256 IS NULL OR request_sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS agent_runs_evidence_array_check;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_evidence_array_check CHECK (jsonb_typeof(evidence_state) = 'array');
COMMIT;
