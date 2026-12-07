export * from "./document-errors.js";
import type { MaintenanceStoreFactory } from "./maintenance.js";
export * from "./maintenance.js";
import type { ConversationStoreFactory } from "./conversations.js";
export * from "./conversations.js";
import type {
  EmbeddingTask,
  AgentToolEvent,
  EventsMessage,
  GuardrailEvent,
  IngestStage,
  IngestionWorkflowParams,
  StorageMetrics,
  UsageBucket,
  UsageEvent,
  UsageKind,
} from "@platform/contracts";
import type {
  AuditEntry,
  CreateUploadInput,
  CreatedUpload,
  DocumentRow,
  DocumentVersionRow,
  HydratedChunk,
  IngestionJobRow,
  ScoredId,
  TenantScope,
} from "./types.js";

export type {
  AuditEntry,
  CreateUploadInput,
  CreatedUpload,
  DocumentRow,
  DocumentVersionRow,
  HydratedChunk,
  IngestionJobRow,
  ScoredId,
  TenantScope,
} from "./types.js";

/**
 * Ports (agent.md §17 rule 1, §18 module rule): modules depend on these
 * interfaces only. Adapters implement them; tests substitute fakes.
 *
 * Tenant scoping is **structural**: every store is obtained through
 * `forTenant(scope)`, so a module cannot forget a tenant filter and cannot
 * reach another tenant's data even if it tried (§12.3).
 */

// ---------------------------------------------------------------------------
// Documents (§4.5 A, §6.1)
// ---------------------------------------------------------------------------
export interface DocumentStore {
  createUpload(input: CreateUploadInput): Promise<CreatedUpload>;
  get(documentId: string): Promise<{
    document: DocumentRow;
    version: DocumentVersionRow | null;
  } | null>;
  list(query: {
    cursor?: string;
    limit: number;
    status?: string;
    visibility?: string;
    /** Only documents the caller may read (§8.6). */
    principalKeys: readonly string[];
  }): Promise<{ items: DocumentRow[]; nextCursor: string | null }>;
  markUploaded(params: {
    documentId: string;
    versionId: string;
    sizeBytes: number;
    sha256: string;
  }): Promise<void>;
  /**
   * Soft delete + chunk deactivation + corpus_version bump + audit entry, all
   * in ONE transaction (§4.5 D, §4.6: security-critical writes bypass queues).
   */
  softDelete(
    documentId: string,
    audit: AuditEntry,
  ): Promise<{ corpusVersion: number }>;
  corpusVersion(): Promise<number>;
}

export interface DocumentStoreFactory {
  forTenant(scope: TenantScope): DocumentStore;
}

// ---------------------------------------------------------------------------
// Ingestion jobs (§7.1) — Neon is the source of truth for progress
// ---------------------------------------------------------------------------
export interface IngestionJobStore {
  create(params: { versionId: string; kind: string }): Promise<IngestionJobRow>;
  getLatestForVersion(versionId: string): Promise<IngestionJobRow | null>;
  update(params: {
    jobId: string;
    stage?: IngestStage;
    status?: string;
    errorCode?: string | null;
    errorDetail?: string | null;
    attempts?: number;
    stats?: Record<string, unknown>;
  }): Promise<void>;
}

export interface IngestionJobStoreFactory {
  forTenant(scope: TenantScope): IngestionJobStore;
}

// ---------------------------------------------------------------------------
// Embedding spaces (§6.1) — global reference table
// ---------------------------------------------------------------------------
export interface EmbeddingSpaceStore {
  /** Idempotent: the (provider, model, dims, tasks) tuple is unique. */
  ensure(params: {
    provider: string;
    model: string;
    dims: number;
    taskDoc: string;
    taskQuery: string;
    normalized: boolean;
  }): Promise<string>;
  getActive(dims: number): Promise<{ id: string; model: string } | null>;
}

// ---------------------------------------------------------------------------
// Retrieval channels (§8.1, §8.2)
// ---------------------------------------------------------------------------
export interface VectorIndex {
  /**
   * Filtered ANN over `chunks.embedding`. Filters (tenant, ACL, is_active,
   * quarantine) are applied INSIDE the query — never after — and the adapter
   * sets `hnsw.iterative_scan = relaxed_order` plus a scan-memory budget so
   * filtering does not wreck recall (§6.1, ADR-0016).
   */
  search(params: {
    embedding: readonly number[];
    k: number;
    principalKeys: readonly string[];
    documentIds?: readonly string[];
    includeQuarantined: boolean;
  }): Promise<ScoredId[]>;
}

export interface LexicalIndex {
  /** Higher score = better; adapters normalize (§8.2). */
  search(params: {
    query: string;
    k: number;
    principalKeys: readonly string[];
    documentIds?: readonly string[];
    includeQuarantined: boolean;
  }): Promise<ScoredId[]>;
  /** Adapter name for logs/metrics. */
  readonly adapter: "lakebase_bm25" | "tsvector";
}

export interface VectorIndexFactory {
  forTenant(scope: TenantScope): VectorIndex;
}

export interface LexicalIndexFactory {
  forTenant(scope: TenantScope): LexicalIndex;
}

// ---------------------------------------------------------------------------
// Reranking (§8.4) — Phase 2
// ---------------------------------------------------------------------------
export interface RerankCandidate {
  id: string;
  /**
   * The rerank VIEW, not the chunk's full text: `section_path` plus the first
   * ≤ 400 tokens (`core.rerankView`). Cross-encoders cap near 512 tokens per
   * pair (§3.4) while a §7.2 chunk runs to 800, so sending full text would be
   * truncated unpredictably inside the model.
   */
  text: string;
}

export interface Reranker {
  /**
   * Score candidates against the query. Higher is better, on the single [0,1]
   * scale `core.sigmoid` defines — the adapter owns the mapping (BGE returns
   * unbounded logits) so `earlyAbstainScore` means the same thing whichever
   * adapter is configured.
   *
   * Returning FEWER candidates than were passed is allowed and means "unscored":
   * `core.orderAfterRerank` appends those in RRF order rather than dropping
   * them. Throwing is also allowed — the caller applies the §8.4 timeout budget
   * and falls back to RRF order, recording `degraded: ["rerank"]` (§15.3 step 2).
   */
  rerank(params: {
    query: string;
    candidates: readonly RerankCandidate[];
    topK: number;
    timeoutMs: number;
  }): Promise<RerankResult>;
  /** Adapter name, for logs and for telling a skip from a misconfiguration. */
  readonly adapter: RerankerAdapterName;
}

export type RerankerAdapterName = "workers_ai" | "gemini_listwise" | "noop";

/**
 * What a rerank call cost, so §14.3 can hold in Phase 2 too: "every paid call
 * produces a usage event".
 *
 * The spec writes this port as returning a bare `{id, score}[]`. It returns a
 * result object instead because a rerank is a PAID call — §3.4 prices
 * `bge-reranker-base` at $0.003 per million input tokens and `prices.yaml`
 * already carries a `reranker` row — and an adapter that cannot report its own
 * input tokens forces the caller to re-derive them, which is how unmetered spend
 * happens. `usage` is optional so the noop adapter can honestly report none.
 */
export interface RerankUsage {
  provider: string;
  model: string;
  inputTokens: number;
  cached?: boolean;
}

export interface RerankResult {
  scores: Array<{ id: string; score: number }>;
  /** Omitted when nothing was charged (noop, or an empty candidate list). */
  usage?: RerankUsage;
}

// ---------------------------------------------------------------------------
// Graph channel (§8.1, §6.2) — Phase 2
// ---------------------------------------------------------------------------
/**
 * The closed catalog of §8.1. Four fixed templates and nothing else: no
 * LLM-generated Cypher, ever (§12.3 rule 3, §17 anti-patterns). Each one is a
 * parameterized file in `graph/queries/` anchored on `$tenant_id`, which
 * `scripts/cypher-tenant-lint.sh` enforces in CI.
 */
export type GraphTemplate =
  "neighborhood" | "paths" | "chunks_for_entities" | "expand_context";

export interface LinkedEntity {
  id: string;
  type: string;
  name: string;
  /**
   * How the link was made, strongest evidence first. Logged and used to damp weak
   * links: a trigram hit on a short name ("IT", "May") is far less trustworthy
   * than an exact normalized-name match, and §8.1 asks for hub-damped scoring
   * rather than trusting every link.
   *
   * `both` means the lexical and semantic matchers independently agreed, which is
   * the case worth expanding to `hops=2`.
   */
  matchedBy: "exact" | "trigram" | "embedding" | "both";
  /** 0..1 confidence from the linker, before hub damping. */
  score: number;
}

/**
 * Entity linking runs in NEON, not in Neo4j (§8.1): the `entities` table already
 * carries an embedding and a trigram index (§6.1), so linking is one query on the
 * connection the request already has. Neo4j is then asked only about entities we
 * resolved, which keeps the graph-api call small enough for its 400 ms budget.
 */
export interface EntityLinker {
  link(params: {
    query: string;
    /** Query embedding, when the vector channel already produced one. */
    embedding?: readonly number[];
    k: number;
  }): Promise<LinkedEntity[]>;
}

export interface GraphRetrievalResult {
  /** Chunk ids + scores ONLY. Never text (§4.4 rule 5) — hydration is in Neon. */
  hits: ScoredId[];
  /** `RELATES` edge ids backing the hits: the evidence trail for citations. */
  evidenceIds: string[];
}

export interface GraphIndex {
  /**
   * `POST /internal/graph/retrieve` on graph-api, reached only through
   * Tunnel → nginx (§5.3) and authenticated with BOTH the Access service token
   * and a ≤ 60 s tenant-bound JWT (§5.4).
   *
   * The hard timeout (default 400 ms) and the circuit breaker live in the
   * caller, not here: §8.1 says a slow graph channel is DROPPED and recorded,
   * and only the search module knows the remaining request budget.
   */
  retrieve(params: {
    entityIds: readonly string[];
    template: GraphTemplate;
    /** §8.1: `paths` ≤ 4 hops. graph-api clamps to 1..4 as well. */
    hops?: number;
    k: number;
    /**
     * Request id, sent as the JWT `sub` and `x-request-id` so one graph call can
     * be traced back to one search across two processes and two log streams
     * (§16.2). Never used for authorization — the tenant claim is.
     */
    requestId?: string;
  }): Promise<GraphRetrievalResult>;
}

export interface EntityLinkerFactory {
  forTenant(scope: TenantScope): EntityLinker;
}

export interface GraphIndexFactory {
  forTenant(scope: TenantScope): GraphIndex;
}

/** ACL-filtered hydration — the single authorization enforcement point (§8.6). */
export interface ChunkHydrator {
  hydrate(params: {
    hits: ReadonlyArray<{ id: string; score: number; channels: string[] }>;
    principalKeys: readonly string[];
    includeQuarantined: boolean;
    snippetChars: number;
    /**
     * How much text to project, when it differs from the response snippet.
     *
     * §8.4 hydrates the RERANK VIEWS (section_path + ≤ 400 tokens ≈ 1600 chars)
     * for all N candidates but only needs the short snippet in the response, so
     * retrieval asks for the wider projection once and slices it down rather than
     * paying two round trips on the hot path (§15.2). The agent (Phase 3) is the
     * caller that needs true full text, and only for the final `top_k` — it
     * re-hydrates those ids instead of widening every candidate.
     */
    textChars?: number;
  }): Promise<HydratedChunk[]>;
}

export interface ChunkHydratorFactory {
  forTenant(scope: TenantScope): ChunkHydrator;
}

// ---------------------------------------------------------------------------
// Embeddings & LLM (§13.1) — through Cloudflare AI Gateway (§5.2)
// ---------------------------------------------------------------------------
export interface EmbeddingUsage {
  estimated?: boolean;
  provider: string;
  model: string;
  tokens: number;
  cached: boolean;
}

export interface ProviderCallOptions {
  /** Agent calls reserve each attempt separately; never retry invisibly. */
  retry?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface EmbeddingProvider {
  /** Matryoshka-truncated to the configured dims and L2-normalized (§6.1). */
  embed(
    texts: readonly string[],
    task: EmbeddingTask,
    options?: ProviderCallOptions,
  ): Promise<{ vectors: number[][]; usage: EmbeddingUsage }>;
  readonly space: {
    provider: string;
    model: string;
    dims: number;
    taskDoc: string;
    taskQuery: string;
  };
}

export interface LlmResult {
  usageEstimated?: boolean;
  text: string;
  providerTtftMs?: number;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cached: boolean;
  finishReason: string;
}

export interface LlmRequest extends ProviderCallOptions {
  /** Provider streaming is buffered until application safety/ACL verification. */
  stream?: boolean;
  ttftTimeoutMs?: number;
  maxResponseChars?: number;
  model: string;
  system?: string;
  prompt: string;
  maxOutputTokens?: number;
  temperature?: number;
  responseMimeType?: "application/json";
  /** Deterministic steps may be cached (§8.5); prompts are hashed, never logged. */
  cacheKey?: string;
  timeoutMs?: number;
}

export interface LlmProvider {
  generate(req: LlmRequest): Promise<LlmResult>;
}

// ---------------------------------------------------------------------------
// Objects, caches, queues, workflows
// ---------------------------------------------------------------------------
export interface PresignedUpload {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
}

export interface ObjectStore {
  /** Scoped to exactly one key and short-lived (§12.3 rule 6). */
  presignPut(params: {
    key: string;
    contentType: string;
    sha256Hex: string;
    ttlSeconds: number;
  }): Promise<PresignedUpload>;
  head(key: string): Promise<{
    exists: boolean;
    sizeBytes: number;
    etag: string | null;
    contentType: string | null;
  }>;
  /** First bytes only — used to verify the %PDF- magic (§12.4). */
  peek(key: string, bytes: number): Promise<Uint8Array | null>;
}

export interface CacheStore {
  getJson<T>(key: string): Promise<T | null>;
  putJson(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

export interface EventPublisher {
  /** One message per run/job, all its events (§4.6). */
  publish(message: EventsMessage): Promise<void>;
}

export interface WorkflowStarter {
  startIngestion(
    params: IngestionWorkflowParams,
  ): Promise<{ instanceId: string }>;
}

// ---------------------------------------------------------------------------
// Metering (§14.3)
// ---------------------------------------------------------------------------
export interface UsageStore {
  /** Idempotent by event_id (`ON CONFLICT DO NOTHING`) — at-least-once queues. */
  insertUsage(events: readonly UsageEvent[]): Promise<number>;
  insertGuardrails(events: readonly GuardrailEvent[]): Promise<number>;
  summarize(params: {
    from: Date;
    to: Date;
    groupBy: "day" | "kind" | "model";
  }): Promise<{
    buckets: UsageBucket[];
    totalCostMicroUsd: number;
    totalEvents: number;
  }>;
  storageMetrics(): Promise<StorageMetrics>;
}

export interface UsageStoreFactory {
  forTenant(scope: TenantScope): UsageStore;
}

/** Pure price lookup over policies/prices.yaml (§14.1 rule 4). */
export interface PriceBook {
  microUsdPerUnit(
    provider: string,
    model: string,
    unit: string,
  ): number | undefined;
  costMicroUsd(params: {
    kind: UsageKind;
    provider?: string;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    units?: number;
  }): { costMicroUsd: number; unitPriceSnapshot: Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// Health & warm-up (§15.4): wake Neon cheaply, never with a keep-alive cron
// ---------------------------------------------------------------------------
export interface HealthStore {
  /** `select 1` — proves connectivity and wakes a scaled-to-zero compute. */
  ping(): Promise<boolean>;
  /** Cheap tenant-scoped touch so the first real query is not the cold one. */
  warm(tenantId: string): Promise<{ latencyMs: number }>;
}

/**
 * Aggregate of tenant-scoped stores. Adapters implement it; fakes substitute
 * it in tests, which is why it is a port and not the Neon class itself.
 */
export interface ToolAuditStoreFactory {
  forTenant(scope: TenantScope): {
    record(runId: string, event: AgentToolEvent): Promise<void>;
  };
}

export interface Backend {
  console: import("./console.js").ConsoleStoreFactory;
  maintenance: MaintenanceStoreFactory;
  toolAudit: ToolAuditStoreFactory;
  conversations: ConversationStoreFactory;
  documents: DocumentStoreFactory;
  jobs: IngestionJobStoreFactory;
  usage: UsageStoreFactory;
  embeddingSpaces: EmbeddingSpaceStore;
  vector: VectorIndexFactory;
  lexical: LexicalIndexFactory;
  hydrator: ChunkHydratorFactory;
  health: HealthStore;
  /**
   * Phase 2 graph channel (§8.1). Optional on the backend because a deployment
   * without Neo4j still serves search — the route that wanted the graph channel
   * records `degraded: ["graph"]` instead of failing (§15.3 step 1).
   */
  entities?: EntityLinkerFactory;
  graph?: GraphIndexFactory;
}

// ---------------------------------------------------------------------------
// Quota governor (§13.2) — wraps an LlmProvider/EmbeddingProvider
// ---------------------------------------------------------------------------
export interface QuotaGate {
  /** Reserves quota for one call; returns retry-after when exhausted. */
  reserve(params: {
    model: string;
    tokens: number;
    now?: number;
  }): { ok: true } | { ok: false; reason: string; retryAfterMs: number };
}
export * from "./console.js";
