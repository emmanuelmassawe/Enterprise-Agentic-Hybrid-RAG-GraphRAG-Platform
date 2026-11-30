/**
 * Shared enums/constants (agent.md §11: "Shared enums/constants live in
 * packages/contracts"). Single source of truth for values that cross the
 * gateway → api → Python boundary. Keep in sync with policies/*.yaml and
 * db/migrations (CHECK constraints) — CI validates the policy files.
 */

/** RBAC roles (agent.md §12.1). */
export const ROLES = [
  "owner",
  "admin",
  "member",
  "viewer",
  "reviewer",
] as const;
export type Role = (typeof ROLES)[number];

/** Permissions (agent.md §12.1). */
export const PERMISSIONS = [
  "documents:read",
  "documents:write",
  "documents:delete",
  "email:send",
  "approvals:decide",
  "review:write",
  "admin:*",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** HITL risk tiers (agent.md §9.5). */
export const HITL_TIERS = ["T0", "T1", "T2", "T3"] as const;
export type HitlTier = (typeof HITL_TIERS)[number];

/** Guardrail verdicts (agent.md §10.2). */
export const GUARD_VERDICTS = [
  "allow",
  "flag",
  "redact",
  "block",
  "escalate",
] as const;
export type GuardVerdict = (typeof GUARD_VERDICTS)[number];

/** Retrieval routes (agent.md §8.7). */
export const RETRIEVAL_ROUTES = [
  "chitchat",
  "lookup",
  "relational",
  "global",
] as const;
export type RetrievalRoute = (typeof RETRIEVAL_ROUTES)[number];

/** Document visibility (agent.md §6.1). */
export const DOCUMENT_VISIBILITY = ["tenant", "restricted"] as const;
export type DocumentVisibility = (typeof DOCUMENT_VISIBILITY)[number];

/** Approval states (agent.md §6.1). */
export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "expired",
  "cancelled",
  "executed",
  "failed",
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** Email outbox states (agent.md §6.1). */
export const EMAIL_STATUSES = [
  "drafted",
  "pending_approval",
  "approved",
  "rejected",
  "sending",
  "sent",
  "delivered",
  "bounced",
  "complained",
  "failed",
] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

/** Review-queue states (agent.md §6.1). */
export const REVIEW_STATUSES = [
  "open",
  "claimed",
  "resolved",
  "dismissed",
] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** Review-queue reasons (agent.md §6.1). */
export const REVIEW_REASONS = [
  "low_confidence",
  "guard_flag",
  "user_feedback",
  "sampled",
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

/** Usage-event kinds (agent.md §6.1, §14.3). */
export const USAGE_KINDS = [
  "llm",
  "embedding",
  "rerank",
  "guard",
  "email",
  "storage",
  "queue",
] as const;
export type UsageKind = (typeof USAGE_KINDS)[number];

/** Embedding task types (agent.md §6.1). */
export const EMBEDDING_TASKS = [
  "RETRIEVAL_DOCUMENT",
  "RETRIEVAL_QUERY",
] as const;
export type EmbeddingTask = (typeof EMBEDDING_TASKS)[number];

/** Ingestion error codes (agent.md §7.4). */
export const INGEST_ERROR_CODES = [
  "needs_ocr",
  "corrupt_pdf",
  "too_large",
  "llm_rate_limited",
  "llm_invalid_output",
  "graph_unavailable",
  "llm_budget_exhausted",
  "internal",
] as const;
export type IngestErrorCode = (typeof INGEST_ERROR_CODES)[number];

/** Stable API error codes (agent.md §11, RFC 9457). */
export const ERROR_CODES = [
  "validation_failed",
  "unauthorized",
  "forbidden",
  "not_found",
  "rate_limited",
  "budget_exceeded",
  "guardrail_blocked",
  "approval_required",
  "conflict",
  "degraded",
  "service_unavailable",
  "internal",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** SSE event names (agent.md §9.6). */
export const SSE_EVENTS = [
  "status",
  "tool_call",
  "tool_result",
  "token",
  "citations",
  "approval_required",
  "approval_resolved",
  "degraded",
  "done",
  "error",
] as const;
export type SseEvent = (typeof SSE_EVENTS)[number];

/** Degradation-ladder steps (agent.md §15.3). */
export const DEGRADED_STEPS = [
  "graph",
  "rerank",
  "grade_verify",
  "reduced_context",
  "retrieval_only",
] as const;
export type DegradedStep = (typeof DEGRADED_STEPS)[number];

/** Queue names (agent.md §4.6). */
export const QUEUES = ["ingest-jobs", "events", "webhooks"] as const;
export type QueueName = (typeof QUEUES)[number];

/** Ingest-job message kinds (agent.md §4.6). */
export const INGEST_JOB_KINDS = [
  "ingest",
  "graph_rebuild",
  "graph_retry",
] as const;
export type IngestJobKind = (typeof INGEST_JOB_KINDS)[number];

// ---------------------------------------------------------------------------
// Agent loop (agent.md §9). Phase 3.
// ---------------------------------------------------------------------------

/**
 * The §9.1 state machine. Explicit states rather than free-form ReAct: a state
 * that is not in this list cannot be entered, which is what makes "the agent
 * never takes an unbounded action" a property of the vocabulary instead of a
 * property of a prompt.
 */
export const AGENT_STATES = [
  "route",
  "retrieve",
  "grade",
  "rewrite",
  "synthesize",
  "verify",
  "revise",
  "tool_call",
  "approval_wait",
  "done",
  "abstain",
] as const;
export type AgentState = (typeof AGENT_STATES)[number];

/** `agent_runs.status` (agent.md §6.1 CHECK constraint). */
export const AGENT_RUN_STATUSES = [
  "running",
  "done",
  "abstained",
  "failed",
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

/**
 * Existing `agent_steps.kind` CHECK constraint. A rewrite is persisted as grade
 * and a revision as synthesize; summary.state records the precise state without
 * raw text. No database migration is needed for the read-only loop.
 */
export const AGENT_STEP_KINDS = [
  "route",
  "retrieve",
  "grade",
  "synthesize",
  "verify",
  "tool",
] as const;
export type AgentStepKind = (typeof AGENT_STEP_KINDS)[number];

/** `messages.role` (agent.md §6.1 CHECK constraint). */
export const MESSAGE_ROLES = ["user", "assistant", "system", "tool"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

/**
 * The §9.3 tool allow-list. This array IS the allow-list: a tool name that is
 * not here has no schema, no permission and no tier, so it cannot be called
 * (§9.4: "tool arguments are validated by schema and policy, never by the
 * model's say-so"). Phase 3 ships the four read-only T0 tools; the side-effect
 * tools arrive with the approval machinery in Phase 4 but are named now so the
 * tier table and the allow-list cannot drift apart.
 */
export const TOOL_NAMES = [
  "search_knowledge",
  "graph_explore",
  "get_chunks",
  "list_documents",
  "request_document_ingestion",
  "draft_email",
  "send_email",
  "request_document_deletion",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** The tools Phase 3 may execute: read-only, no side effects (§9.3, §21 Phase 3). */
export const READ_ONLY_TOOLS: readonly ToolName[] = [
  "search_knowledge",
  "graph_explore",
  "get_chunks",
  "list_documents",
];

/** Default embedding space (agent.md §6.1: 768-dim halfvec, Matryoshka). */
export const DEFAULT_EMBED_DIMS = 768;
