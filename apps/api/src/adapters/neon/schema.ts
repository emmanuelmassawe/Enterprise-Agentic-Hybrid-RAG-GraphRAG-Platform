import type { Generated } from "kysely";

/**
 * Kysely schema mirroring `db/migrations/0001_baseline.sql` (agent.md §6.1).
 *
 * Hand-written on purpose: `kysely-codegen` needs a live database, which CI
 * only has for the integration job. The integration suite asserts that this
 * type matches reality by exercising real queries (`src/integration/`).
 *
 * Postgres → TS mapping used here:
 *   uuid/text/enum → string · timestamptz → Date · jsonb → Json
 *   numeric/bigint → string (exact) · halfvec/tsvector → string
 */

export type Json = Record<string, unknown> | unknown[] | null;

export interface TenantsTable {
  id: Generated<string>;
  external_org_id: string | null;
  name: string;
  plan: Generated<string>;
  status: Generated<string>;
  corpus_version: Generated<string>; // bigint → string
  settings: Generated<Json>;
  created_at: Generated<Date>;
}

export interface UsersTable {
  id: Generated<string>;
  tenant_id: string;
  external_user_id: string | null;
  email: string;
  role: Generated<string>;
  created_at: Generated<Date>;
}

export interface PlansTable {
  id: string;
  name: string;
  limits: Generated<Json>;
  created_at: Generated<Date>;
}

export interface EmbeddingSpacesTable {
  id: Generated<string>;
  provider: string;
  model: string;
  dims: Generated<number>;
  task_doc: string;
  task_query: string;
  normalized: Generated<boolean>;
  created_at: Generated<Date>;
}

export interface DocumentsTable {
  id: Generated<string>;
  tenant_id: string;
  title: string;
  mime_type: Generated<string>;
  language: Generated<string>;
  visibility: Generated<string>;
  current_version_id: string | null;
  status: Generated<string>;
  created_by: string | null;
  deleted_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface DocumentVersionsTable {
  id: Generated<string>;
  document_id: string;
  tenant_id: string;
  version: number;
  r2_key: string;
  sha256: string;
  size_bytes: Generated<string>; // bigint
  page_count: number | null;
  status: Generated<string>;
  is_current: Generated<boolean>;
  parse_report: Generated<Json>;
  embedding_space_id: string | null;
  /** migration 0003 */
  graph_pending: Generated<boolean>;
  graph_error_code: string | null;
  created_at: Generated<Date>;
}

export interface DocumentAclTable {
  document_id: string;
  tenant_id: string;
  principal_type: string;
  principal_id: string;
  created_at: Generated<Date>;
}

export interface ChunksTable {
  id: Generated<string>;
  tenant_id: string;
  document_id: string;
  version_id: string;
  ordinal: number;
  page_start: number | null;
  page_end: number | null;
  section_path: string | null;
  text: string;
  token_count: Generated<number>;
  content_hash: string;
  /** halfvec(768) — pgvector's text format, e.g. "[0.1,0.2]". */
  embedding: string | null;
  embedding_space_id: string | null;
  is_active: Generated<boolean>;
  flags: Generated<string[]>;
  /** Generated column: never written by the app. */
  tsv: string | null;
  created_at: Generated<Date>;
}

export interface EntitiesTable {
  id: Generated<string>;
  tenant_id: string;
  type: string;
  canonical_name: string;
  name_norm: string;
  aliases: Generated<string[]>;
  description: string | null;
  embedding: string | null;
  embedding_space_id: string | null;
  created_at: Generated<Date>;
}

export interface IngestionJobsTable {
  id: Generated<string>;
  tenant_id: string;
  version_id: string;
  kind: Generated<string>;
  stage: Generated<string>;
  status: Generated<string>;
  attempts: Generated<number>;
  error_code: string | null;
  error_detail: string | null;
  locked_until: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  stats: Generated<Json>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface UsageEventsTable {
  id: Generated<string>;
  tenant_id: string;
  user_id: string | null;
  run_id: string | null;
  ts: Generated<Date>;
  kind: string;
  provider: string | null;
  model: string | null;
  input_tokens: Generated<number>;
  output_tokens: Generated<number>;
  units: Generated<string>; // numeric
  unit_price_snapshot: Generated<Json>;
  cost_micro_usd: Generated<string>; // bigint
  cached: Generated<boolean>;
  meta: Generated<Json>;
  event_id: string;
  created_at: Generated<Date>;
}

export interface GuardrailEventsTable {
  id: Generated<string>;
  tenant_id: string;
  run_id: string | null;
  stage: string;
  guard_id: string;
  verdict: string;
  score: number | null;
  reasons: Generated<Json>;
  latency_ms: number | null;
  at: Generated<Date>;
}

export interface AuditLogTable {
  id: Generated<string>;
  tenant_id: string;
  actor: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  meta: Generated<Json>;
  at: Generated<Date>;
}

export interface LlmCacheTable {
  key: string;
  tenant_id: string;
  response: Json;
  model: string;
  created_at: Generated<Date>;
}

// Phase 3/4 tables (typed now so the schema type is complete and drift-free).
export interface ConversationsTable {
  request_sha256: string | null;
  id: Generated<string>;
  tenant_id: string;
  user_id: string | null;
  title: string | null;
  created_at: Generated<Date>;
}

export interface MessagesTable {
  id: Generated<string>;
  conversation_id: string;
  tenant_id: string;
  role: string;
  content: string;
  citations: Generated<Json>;
  run_id: string | null;
  created_at: Generated<Date>;
}

export interface AgentRunsTable {
  request_sha256: string | null;
  lease_expires_at: Date | null;
  result: Json | null;
  evidence_state: Generated<Json>;
  reserved_usage: Json | null;
  usage_estimated: Generated<boolean>;
  id: Generated<string>;
  tenant_id: string;
  user_id: string | null;
  conversation_id: string | null;
  route: string | null;
  status: Generated<string>;
  steps: Generated<number>;
  llm_calls: Generated<number>;
  tokens_in: Generated<number>;
  tokens_out: Generated<number>;
  cost_micro_usd: Generated<string>;
  latency_ms: number | null;
  degraded: Generated<string[]>;
  prompt_version: string | null;
  error_code: string | null;
  created_at: Generated<Date>;
}

export interface AgentStepsTable {
  id: Generated<string>;
  run_id: string;
  tenant_id: string;
  idx: number;
  kind: string;
  latency_ms: number | null;
  summary: Generated<Json>;
  created_at: Generated<Date>;
}

export interface ApprovalsTable {
  id: Generated<string>;
  tenant_id: string;
  kind: string;
  tier: string;
  payload: Generated<Json>;
  payload_sha256: string;
  status: Generated<string>;
  requested_by: string | null;
  requested_run_id: string | null;
  required_roles: Generated<string[]>;
  second_approver: Generated<boolean>;
  decided_by: string | null;
  decided_at: Date | null;
  expires_at: Date | null;
  executed_at: Date | null;
  result: Generated<Json>;
  created_at: Generated<Date>;
}

export interface EmailOutboxTable {
  id: Generated<string>;
  tenant_id: string;
  created_by: string | null;
  approval_id: string | null;
  to_addrs: Generated<string[]>;
  subject: Generated<string>;
  body_html: string | null;
  body_text: string | null;
  status: Generated<string>;
  resend_id: string | null;
  idempotency_key: string;
  created_at: Generated<Date>;
}

export interface ReviewQueueTable {
  id: Generated<string>;
  tenant_id: string;
  run_id: string | null;
  message_id: string | null;
  reason: string;
  status: Generated<string>;
  reviewer_id: string | null;
  verdict: string | null;
  correction: string | null;
  created_at: Generated<Date>;
  resolved_at: Date | null;
}

export interface AnswerFeedbackTable {
  id: Generated<string>;
  tenant_id: string;
  message_id: string;
  user_id: string | null;
  rating: number | null;
  comment: string | null;
  created_at: Generated<Date>;
}

export interface Database {
  tenants: TenantsTable;
  users: UsersTable;
  plans: PlansTable;
  embedding_spaces: EmbeddingSpacesTable;
  documents: DocumentsTable;
  document_versions: DocumentVersionsTable;
  document_acl: DocumentAclTable;
  chunks: ChunksTable;
  entities: EntitiesTable;
  ingestion_jobs: IngestionJobsTable;
  usage_events: UsageEventsTable;
  guardrail_events: GuardrailEventsTable;
  audit_log: AuditLogTable;
  llm_cache: LlmCacheTable;
  conversations: ConversationsTable;
  messages: MessagesTable;
  agent_runs: AgentRunsTable;
  agent_steps: AgentStepsTable;
  approvals: ApprovalsTable;
  email_outbox: EmailOutboxTable;
  review_queue: ReviewQueueTable;
  answer_feedback: AnswerFeedbackTable;
}
