-- Bounded daily Phase-3 metadata retention; no privileged cross-tenant function.
BEGIN;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS tool_events jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS guard_stats jsonb NOT NULL DEFAULT '{"tier0Ms":0,"tier1Invoked":false}';
CREATE INDEX IF NOT EXISTS agent_runs_retention_idx ON agent_runs (tenant_id, created_at, id) WHERE status <> 'running';
CREATE INDEX IF NOT EXISTS guardrail_events_retention_idx ON guardrail_events (tenant_id, at, id);
CREATE INDEX IF NOT EXISTS conversations_retention_idx ON conversations (tenant_id, created_at, id);
CREATE INDEX IF NOT EXISTS messages_run_tenant_idx ON messages (tenant_id, run_id);
COMMIT;
