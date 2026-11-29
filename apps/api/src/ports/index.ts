import type {
  EmbeddingTask,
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
  get(documentId: string): Promise<{ document: DocumentRow; version: DocumentVersionRow | null } | null>;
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
  softDelete(documentId: string, audit: AuditEntry): Promise<{ corpusVersion: number }>;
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

/** ACL-filtered hydration — the single authorization enforcement point (§8.6). */
export interface ChunkHydrator {
  hydrate(params: {
    hits: ReadonlyArray<{ id: string; score: number; channels: string[] }>;
    principalKeys: readonly string[];
    includeQuarantined: boolean;
    snippetChars: number;
  }): Promise<HydratedChunk[]>;
}

export interface ChunkHydratorFactory {
  forTenant(scope: TenantScope): ChunkHydrator;
}

// ---------------------------------------------------------------------------
// Embeddings & LLM (§13.1) — through Cloudflare AI Gateway (§5.2)
// ---------------------------------------------------------------------------
export interface EmbeddingUsage {
  provider: string;
  model: string;
  tokens: number;
  cached: boolean;
}

export interface EmbeddingProvider {
  /** Matryoshka-truncated to the configured dims and L2-normalized (§6.1). */
  embed(texts: readonly string[], task: EmbeddingTask): Promise<{ vectors: number[][]; usage: EmbeddingUsage }>;
  readonly space: { provider: string; model: string; dims: number; taskDoc: string; taskQuery: string };
}

export interface LlmResult {
  text: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cached: boolean;
  finishReason: string;
}

export interface LlmRequest {
  model: string;
  system?: string;
  prompt: string;
  maxOutputTokens?: number;
  temperature?: number;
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
  presignPut(params: { key: string; contentType: string; sha256Hex: string; ttlSeconds: number }): Promise<PresignedUpload>;
  head(key: string): Promise<{ exists: boolean; sizeBytes: number; etag: string | null; contentType: string | null }>;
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
  startIngestion(params: IngestionWorkflowParams): Promise<{ instanceId: string }>;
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
  }): Promise<{ buckets: UsageBucket[]; totalCostMicroUsd: number; totalEvents: number }>;
  storageMetrics(): Promise<StorageMetrics>;
}

export interface UsageStoreFactory {
  forTenant(scope: TenantScope): UsageStore;
}

/** Pure price lookup over policies/prices.yaml (§14.1 rule 4). */
export interface PriceBook {
  microUsdPerUnit(provider: string, model: string, unit: string): number | undefined;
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
export interface Backend {
  documents: DocumentStoreFactory;
  jobs: IngestionJobStoreFactory;
  usage: UsageStoreFactory;
  embeddingSpaces: EmbeddingSpaceStore;
  vector: VectorIndexFactory;
  lexical: LexicalIndexFactory;
  hydrator: ChunkHydratorFactory;
  health: HealthStore;
}

// ---------------------------------------------------------------------------
// Quota governor (§13.2) — wraps an LlmProvider/EmbeddingProvider
// ---------------------------------------------------------------------------
export interface QuotaGate {
  /** Reserves quota for one call; returns retry-after when exhausted. */
  reserve(params: { model: string; tokens: number; now?: number }): { ok: true } | { ok: false; reason: string; retryAfterMs: number };
}
