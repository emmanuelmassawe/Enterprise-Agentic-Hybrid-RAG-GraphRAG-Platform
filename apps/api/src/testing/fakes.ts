import { AgentToolEventSchema } from "@platform/contracts";
import {
  FakeConversationStore,
  type FakeConversation,
  type FakeMessage,
  type FakeRun,
} from "./conversations.js";
import type {
  AclPrincipal,
  DocumentStatus,
  DocumentVisibility,
  EventsMessage,
  GuardrailEvent,
  IngestJobStatus,
  IngestStage,
  IngestionWorkflowParams,
  StorageMetrics,
  UsageBucket,
  UsageEvent,
} from "@platform/contracts";
import type { EmbeddingTask } from "@platform/contracts";
import type { ScoredId } from "@platform/core";
import type {
  AuditEntry,
  Backend,
  ChunkHydrator,
  CreateUploadInput,
  CreatedUpload,
  DocumentRow,
  DocumentStore,
  DocumentVersionRow,
  EmbeddingProvider,
  EmbeddingSpaceStore,
  EmbeddingUsage,
  EntityLinker,
  EventPublisher,
  GraphIndex,
  GraphRetrievalResult,
  GraphTemplate,
  HealthStore,
  HydratedChunk,
  IngestionJobRow,
  IngestionJobStore,
  LexicalIndex,
  LinkedEntity,
  LlmProvider,
  LlmRequest,
  LlmResult,
  ObjectStore,
  PresignedUpload,
  RerankCandidate,
  RerankResult,
  Reranker,
  RerankerAdapterName,
  TenantScope,
  UsageStore,
  VectorIndex,
  WorkflowStarter,
} from "../ports/index.js";

/**
 * In-memory fakes for the api Worker's ports (agent.md §17 rule 1).
 *
 * They exist so use cases and routes are tested as units: no Neon, no R2, no
 * Gemini, no Workers runtime. Fakes mirror the *contract* of each adapter, not
 * its implementation — in particular every store is tenant-scoped through
 * `forTenant(scope)` and refuses to see another tenant's rows, which is how the
 * RLS guarantee (§12.3) is asserted without a database.
 */

export const TENANT_A = "11111111-2222-4333-8444-555555555555";
export const TENANT_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
export const USER_A = "00000000-1111-4222-8333-444444444444";

export interface FakeChunk {
  id: string;
  tenantId: string;
  documentId: string;
  versionId: string;
  ordinal: number;
  text: string;
  sectionPath: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  contentHash: string;
  flags: string[];
  isActive: boolean;
  embedding: number[] | null;
}

interface DocumentRecord {
  row: DocumentRow;
  acl: AclPrincipal[];
}

/** Everything a test may want to inspect after a request. */
export interface FakeWorld {
  conversations: Map<string, FakeConversation>;
  runs: Map<string, FakeRun>;
  messages: FakeMessage[];
  documents: Map<string, DocumentRecord>;
  versions: Map<string, DocumentVersionRow>;
  jobs: Map<string, IngestionJobRow>;
  chunks: FakeChunk[];
  usageEvents: UsageEvent[];
  guardrailEvents: GuardrailEvent[];
  embeddingSpaces: Map<string, { id: string; model: string; dims: number }>;
  /** R2 stand-in: key → object bytes. */
  objects: Map<string, { bytes: Uint8Array; contentType: string }>;
  corpusVersion: Map<string, number>;
  audit: Array<AuditEntry & { tenantId: string }>;
  published: EventsMessage[];
  startedWorkflows: Array<{
    params: IngestionWorkflowParams;
    instanceId: string;
  }>;
  presigned: Array<{ key: string; contentType: string; ttlSeconds: number }>;
  /** Counters that prove a call did NOT happen (e.g. no LLM on /v1/search). */
  calls: {
    embed: number;
    llm: number;
    presign: number;
    head: number;
    peek: number;
  };
  clock: { now: number };
}

export function createWorld(): FakeWorld {
  return {
    conversations: new Map(),
    runs: new Map(),
    messages: [],
    documents: new Map(),
    versions: new Map(),
    jobs: new Map(),
    chunks: [],
    usageEvents: [],
    guardrailEvents: [],
    embeddingSpaces: new Map(),
    objects: new Map(),
    corpusVersion: new Map(),
    audit: [],
    published: [],
    startedWorkflows: [],
    presigned: [],
    calls: { embed: 0, llm: 0, presign: 0, head: 0, peek: 0 },
    clock: { now: 1_700_000_000_000 },
  };
}

function now(world: FakeWorld): Date {
  return new Date(world.clock.now);
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

function visibleTo(
  record: DocumentRecord,
  principalKeys: readonly string[],
): boolean {
  if (record.row.deletedAt !== null) return false;
  if (record.row.visibility === "tenant") return true;
  if (record.row.visibility !== "restricted") return false; // fail closed (§12.1)
  const keys = new Set(principalKeys);
  return record.acl.some((p) =>
    keys.has(`${p.principalType}:${p.principalId}`),
  );
}

class FakeDocumentStore implements DocumentStore {
  constructor(
    private readonly world: FakeWorld,
    private readonly scope: TenantScope,
  ) {}

  async createUpload(input: CreateUploadInput): Promise<CreatedUpload> {
    const at = now(this.world);
    const row: DocumentRow = {
      id: input.documentId,
      tenantId: this.scope.tenantId,
      title: input.title,
      mimeType: input.mimeType,
      language: "en",
      visibility: input.visibility,
      status: "pending_upload",
      currentVersionId: null,
      createdBy: this.scope.userId,
      deletedAt: null,
      createdAt: at,
      updatedAt: at,
    };
    this.world.documents.set(input.documentId, { row, acl: [...input.acl] });
    this.world.versions.set(input.versionId, {
      id: input.versionId,
      documentId: input.documentId,
      tenantId: this.scope.tenantId,
      version: input.version,
      r2Key: input.r2Key,
      sha256: input.sha256,
      sizeBytes: input.sizeBytes,
      pageCount: null,
      status: "pending_upload",
      isCurrent: false,
      embeddingSpaceId: input.embeddingSpaceId,
      graphPending: false,
      graphErrorCode: null,
    });
    return {
      documentId: input.documentId,
      versionId: input.versionId,
      version: input.version,
      r2Key: input.r2Key,
    };
  }

  async get(documentId: string): Promise<{
    document: DocumentRow;
    version: DocumentVersionRow | null;
  } | null> {
    const record = this.world.documents.get(documentId);
    // Tenant isolation: another tenant's document does not exist here (§12.3).
    if (!record || record.row.tenantId !== this.scope.tenantId) return null;
    const version =
      [...this.world.versions.values()]
        .filter(
          (v) =>
            v.documentId === documentId && v.tenantId === this.scope.tenantId,
        )
        .sort((a, b) => b.version - a.version)[0] ?? null;
    return { document: record.row, version };
  }

  async list(query: {
    cursor?: string;
    limit: number;
    status?: string;
    visibility?: string;
    principalKeys: readonly string[];
  }): Promise<{ items: DocumentRow[]; nextCursor: string | null }> {
    const rows = [...this.world.documents.values()]
      .filter((r) => r.row.tenantId === this.scope.tenantId)
      .filter((r) => visibleTo(r, query.principalKeys))
      .filter((r) => (query.status ? r.row.status === query.status : true))
      .filter((r) =>
        query.visibility ? r.row.visibility === query.visibility : true,
      )
      .map((r) => r.row)
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      );

    const startIndex = query.cursor
      ? rows.findIndex((r) => r.id === query.cursor) + 1
      : 0;
    const page = rows.slice(
      Math.max(0, startIndex),
      Math.max(0, startIndex) + query.limit,
    );
    const next =
      page.length === query.limit ? (page[page.length - 1]?.id ?? null) : null;
    return { items: page, nextCursor: next };
  }

  async markUploaded(params: {
    documentId: string;
    versionId: string;
    sizeBytes: number;
    sha256: number | string;
  }): Promise<void> {
    const record = this.world.documents.get(params.documentId);
    const version = this.world.versions.get(params.versionId);
    if (!record || !version || record.row.tenantId !== this.scope.tenantId)
      return;
    record.row.status = "uploaded" as DocumentStatus;
    record.row.updatedAt = now(this.world);
    version.status = "uploaded" as DocumentStatus;
    version.sizeBytes = Number(params.sizeBytes);
    version.sha256 = String(params.sha256);
  }

  async softDelete(
    documentId: string,
    audit: AuditEntry,
  ): Promise<{ corpusVersion: number }> {
    const record = this.world.documents.get(documentId);
    if (!record || record.row.tenantId !== this.scope.tenantId) {
      throw new Error("document not found");
    }
    record.row.deletedAt = now(this.world);
    record.row.status = "deleted" as DocumentStatus;
    record.row.updatedAt = record.row.deletedAt;
    for (const version of this.world.versions.values()) {
      if (version.documentId === documentId)
        version.status = "deleted" as DocumentStatus;
    }
    // Chunks leave retrieval immediately (§4.5 D).
    for (const chunk of this.world.chunks) {
      if (chunk.documentId === documentId) chunk.isActive = false;
    }
    // Audit in the SAME transaction — never queued (§4.6).
    this.world.audit.push({ ...audit, tenantId: this.scope.tenantId });
    const next = (this.world.corpusVersion.get(this.scope.tenantId) ?? 0) + 1;
    this.world.corpusVersion.set(this.scope.tenantId, next);
    return { corpusVersion: next };
  }

  async corpusVersion(): Promise<number> {
    return this.world.corpusVersion.get(this.scope.tenantId) ?? 0;
  }
}

// ---------------------------------------------------------------------------
// Ingestion jobs
// ---------------------------------------------------------------------------

class FakeJobStore implements IngestionJobStore {
  private seq = 0;

  constructor(
    private readonly world: FakeWorld,
    private readonly scope: TenantScope,
  ) {}

  async create(params: {
    versionId: string;
    kind: string;
  }): Promise<IngestionJobRow> {
    const id = `job_${this.scope.tenantId.slice(0, 8)}_${++this.seq}`;
    const row: IngestionJobRow = {
      id,
      tenantId: this.scope.tenantId,
      versionId: params.versionId,
      kind: params.kind,
      stage: "fetch" as IngestStage,
      status: "queued" as IngestJobStatus,
      attempts: 0,
      errorCode: null,
      errorDetail: null,
      lockedUntil: null,
      startedAt: null,
      finishedAt: null,
      stats: {},
    };
    this.world.jobs.set(id, row);
    return row;
  }

  async getLatestForVersion(
    versionId: string,
  ): Promise<IngestionJobRow | null> {
    const matches = [...this.world.jobs.values()].filter(
      (j) => j.tenantId === this.scope.tenantId && j.versionId === versionId,
    );
    return matches[matches.length - 1] ?? null;
  }

  async update(params: {
    jobId: string;
    stage?: IngestStage;
    status?: string;
    errorCode?: string | null;
    errorDetail?: string | null;
    attempts?: number;
    stats?: Record<string, unknown>;
  }): Promise<void> {
    const row = this.world.jobs.get(params.jobId);
    if (!row || row.tenantId !== this.scope.tenantId) return;
    if (params.stage) row.stage = params.stage;
    if (params.status) row.status = params.status as IngestJobStatus;
    if (params.errorCode !== undefined) row.errorCode = params.errorCode;
    if (params.errorDetail !== undefined) row.errorDetail = params.errorDetail;
    if (params.attempts !== undefined) row.attempts = params.attempts;
    if (params.stats) row.stats = params.stats;
    if (params.status === "running" && !row.startedAt)
      row.startedAt = now(this.world);
    if (params.status === "done" || params.status === "failed") {
      row.finishedAt = now(this.world);
    }
  }
}

// ---------------------------------------------------------------------------
// Embedding spaces, retrieval channels, hydration
// ---------------------------------------------------------------------------

class FakeEmbeddingSpaces implements EmbeddingSpaceStore {
  constructor(private readonly world: FakeWorld) {}

  async ensure(params: {
    provider: string;
    model: string;
    dims: number;
    taskDoc: string;
    taskQuery: string;
    normalized: boolean;
  }): Promise<string> {
    const key = `${params.provider}|${params.model}|${params.dims}|${params.taskDoc}|${params.taskQuery}`;
    const existing = this.world.embeddingSpaces.get(key);
    if (existing) return existing.id;
    const id = `space_${this.world.embeddingSpaces.size + 1}`;
    this.world.embeddingSpaces.set(key, {
      id,
      model: params.model,
      dims: params.dims,
    });
    return id;
  }

  async getActive(dims: number): Promise<{ id: string; model: string } | null> {
    for (const space of this.world.embeddingSpaces.values()) {
      if (space.dims === dims) return { id: space.id, model: space.model };
    }
    return null;
  }
}

/** Deterministic pseudo-embedding: same text → same vector, no provider call. */
export function fakeVector(text: string, dims = 8): number[] {
  const out = new Array<number>(dims).fill(0);
  for (let i = 0; i < text.length; i += 1) {
    out[i % dims] = (out[i % dims] ?? 0) + text.charCodeAt(i) / 97;
  }
  const norm = Math.sqrt(out.reduce((s, v) => s + v * v, 0)) || 1;
  return out.map((v) => v / norm);
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1)
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

interface ChannelFilter {
  principalKeys: readonly string[];
  documentIds?: readonly string[];
  includeQuarantined: boolean;
}

/** Mirrors the SQL filter in `adapters/neon/stores/retrieval.ts` (§8.6). */
function searchableChunks(
  world: FakeWorld,
  tenantId: string,
  filter: ChannelFilter,
): FakeChunk[] {
  const docIds =
    filter.documentIds && filter.documentIds.length > 0
      ? new Set(filter.documentIds)
      : null;
  return world.chunks.filter((chunk) => {
    if (chunk.tenantId !== tenantId) return false;
    if (!chunk.isActive) return false;
    if (chunk.embedding === null) return false;
    const record = world.documents.get(chunk.documentId);
    if (!record || record.row.deletedAt !== null) return false;
    if (!visibleTo(record, filter.principalKeys)) return false;
    if (
      !filter.includeQuarantined &&
      chunk.flags.includes("injection_suspected")
    )
      return false;
    if (docIds && !docIds.has(chunk.documentId)) return false;
    return true;
  });
}

class FakeVectorIndex implements VectorIndex {
  constructor(
    private readonly world: FakeWorld,
    private readonly scope: TenantScope,
  ) {}

  async search(params: {
    embedding: readonly number[];
    k: number;
    principalKeys: readonly string[];
    documentIds?: readonly string[];
    includeQuarantined: boolean;
  }): Promise<ScoredId[]> {
    const candidates = searchableChunks(
      this.world,
      this.scope.tenantId,
      params,
    );
    return candidates
      .map((chunk) => ({
        id: chunk.id,
        score: cosine(params.embedding, chunk.embedding ?? []),
        contentHash: chunk.contentHash,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, params.k);
  }
}

class FakeLexicalIndex implements LexicalIndex {
  readonly adapter = "tsvector" as const;

  constructor(
    private readonly world: FakeWorld,
    private readonly scope: TenantScope,
  ) {}

  async search(params: {
    query: string;
    k: number;
    principalKeys: readonly string[];
    documentIds?: readonly string[];
    includeQuarantined: boolean;
  }): Promise<ScoredId[]> {
    const queryTokens = new Set(tokens(params.query));
    const candidates = searchableChunks(
      this.world,
      this.scope.tenantId,
      params,
    );
    return candidates
      .map((chunk) => {
        const chunkTokens = tokens(chunk.text);
        const overlap = chunkTokens.filter((t) => queryTokens.has(t)).length;
        return {
          id: chunk.id,
          score: chunkTokens.length === 0 ? 0 : overlap / chunkTokens.length,
          contentHash: chunk.contentHash,
        };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, params.k);
  }
}

class FakeHydrator implements ChunkHydrator {
  constructor(
    private readonly world: FakeWorld,
    private readonly scope: TenantScope,
  ) {}

  async hydrate(params: {
    hits: ReadonlyArray<{ id: string; score: number; channels: string[] }>;
    principalKeys: readonly string[];
    includeQuarantined: boolean;
    snippetChars: number;
    textChars?: number;
  }): Promise<HydratedChunk[]> {
    const out: HydratedChunk[] = [];
    for (const hit of params.hits) {
      const chunk = this.world.chunks.find((c) => c.id === hit.id);
      if (!chunk || chunk.tenantId !== this.scope.tenantId) continue;
      const allowed = searchableChunks(this.world, this.scope.tenantId, {
        principalKeys: params.principalKeys,
        includeQuarantined: params.includeQuarantined,
      }).some((c) => c.id === chunk.id);
      if (!allowed) continue; // the single authorization point (§8.6)
      const record = this.world.documents.get(chunk.documentId);
      out.push({
        chunkId: chunk.id,
        documentId: chunk.documentId,
        documentTitle: record?.row.title ?? "",
        versionId: chunk.versionId,
        ordinal: chunk.ordinal,
        score: hit.score,
        channels: [...hit.channels],
        text: chunk.text.slice(
          0,
          Math.max(params.snippetChars, params.textChars ?? 0),
        ),
        sectionPath: chunk.sectionPath,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        contentHash: chunk.contentHash,
        flags: [...chunk.flags],
      });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Usage & metering sink
// ---------------------------------------------------------------------------

class FakeUsageStore implements UsageStore {
  constructor(
    private readonly world: FakeWorld,
    private readonly scope: TenantScope,
  ) {}

  async insertUsage(events: readonly UsageEvent[]): Promise<number> {
    let inserted = 0;
    for (const event of events) {
      if (event.tenantId !== this.scope.tenantId) continue;
      // `ON CONFLICT (event_id) DO NOTHING` — at-least-once safe (§14.3).
      if (this.world.usageEvents.some((e) => e.eventId === event.eventId))
        continue;
      this.world.usageEvents.push(event);
      inserted += 1;
    }
    return inserted;
  }

  async insertGuardrails(events: readonly GuardrailEvent[]): Promise<number> {
    let inserted = 0;
    for (const event of events) {
      if (event.tenantId !== this.scope.tenantId) continue;
      if (this.world.guardrailEvents.some((e) => e.eventId === event.eventId))
        continue;
      this.world.guardrailEvents.push(event);
      inserted += 1;
    }
    return inserted;
  }

  async summarize(params: {
    from: Date;
    to: Date;
    groupBy: "day" | "kind" | "model";
  }): Promise<{
    buckets: UsageBucket[];
    totalCostMicroUsd: number;
    totalEvents: number;
  }> {
    const inWindow = this.world.usageEvents.filter((e) => {
      if (e.tenantId !== this.scope.tenantId) return false;
      const ts = new Date(e.ts).getTime();
      return ts >= params.from.getTime() && ts <= params.to.getTime();
    });
    const groups = new Map<string, UsageBucket>();
    for (const event of inWindow) {
      const key =
        params.groupBy === "day"
          ? event.ts.slice(0, 10)
          : params.groupBy === "kind"
            ? event.kind
            : (event.model ?? "unknown");
      const bucket =
        groups.get(key) ??
        ({
          key,
          costMicroUsd: 0,
          events: 0,
          inputTokens: 0,
          outputTokens: 0,
        } satisfies UsageBucket);
      bucket.costMicroUsd += event.costMicroUsd;
      bucket.events += 1;
      bucket.inputTokens += event.inputTokens;
      bucket.outputTokens += event.outputTokens;
      groups.set(key, bucket);
    }
    return {
      buckets: [...groups.values()],
      totalCostMicroUsd: inWindow.reduce((sum, e) => sum + e.costMicroUsd, 0),
      totalEvents: inWindow.length,
    };
  }

  async storageMetrics(): Promise<StorageMetrics> {
    const docs = [...this.world.documents.values()].filter(
      (d) => d.row.tenantId === this.scope.tenantId,
    );
    const chunks = this.world.chunks.filter(
      (c) => c.tenantId === this.scope.tenantId,
    );
    return {
      documents: docs.length,
      activeDocuments: docs.filter((d) => d.row.deletedAt === null).length,
      chunks: chunks.length,
      activeChunks: chunks.filter((c) => c.isActive).length,
      quarantinedChunks: chunks.filter((c) =>
        c.flags.includes("injection_suspected"),
      ).length,
      bytesUsed: chunks.reduce((sum, c) => sum + c.text.length, 0),
      corpusVersion: this.world.corpusVersion.get(this.scope.tenantId) ?? 0,
    };
  }
}

class FakeHealth implements HealthStore {
  constructor(private readonly world: FakeWorld) {}

  async ping(): Promise<boolean> {
    return true;
  }

  async warm(tenantId: string): Promise<{ latencyMs: number }> {
    void this.world;
    void tenantId;
    return { latencyMs: 1 };
  }
}

export class FakeBackend implements Backend {
  readonly console: Backend["console"] = {
    forTenant: () => ({
      async list() {
        return { items: [], nextCursor: null };
      },
    }),
  };
  readonly world: FakeWorld;
  readonly conversations: Backend["conversations"];
  readonly maintenance: Backend["maintenance"];
  readonly toolAudit: Backend["toolAudit"];
  readonly documents: Backend["documents"];
  readonly jobs: Backend["jobs"];
  readonly usage: Backend["usage"];
  readonly embeddingSpaces: EmbeddingSpaceStore;
  readonly vector: Backend["vector"];
  readonly lexical: Backend["lexical"];
  readonly hydrator: Backend["hydrator"];
  readonly health: HealthStore;
  /**
   * Set after construction by tests that want a graph channel; `undefined` means
   * "this deployment has no graph-api", which is the default and the honest one
   * for a test that is not about graphs (§15.3 step 1 then applies).
   */
  entities?: Backend["entities"];
  graph?: Backend["graph"];

  /**
   * Everything is assigned in the constructor body on purpose: with
   * `useDefineForClassFields`, field initializers run BEFORE parameter
   * properties are assigned, so `this.world` would still be undefined.
   */
  constructor(
    world: FakeWorld,
    graphLegs: {
      entities?: Backend["entities"];
      graph?: Backend["graph"];
    } = {},
  ) {
    this.world = world;
    this.toolAudit = {
      forTenant: (scope) => ({
        record: async (runId, event) => {
          world.audit.push({
            tenantId: scope.tenantId,
            actor: scope.userId,
            action: `agent.tool.${event.phase}`,
            targetType: "agent_run",
            targetId: runId,
            meta: AgentToolEventSchema.parse(event),
          });
        },
      }),
    };
    this.maintenance = {
      forTenant: (scope) => ({
        sweep: async ({ before, batchSize }) => {
          if (
            !Number.isSafeInteger(batchSize) ||
            batchSize < 1 ||
            batchSize > 1000 ||
            !Number.isFinite(Date.parse(before))
          )
            throw new Error("invalid_maintenance_budget");
          let expired = 0;
          for (const r of world.runs.values())
            if (
              r.tenantId === scope.tenantId &&
              r.row.status === "running" &&
              expired < batchSize &&
              (!r.row.leaseExpiresAt ||
                Date.parse(r.row.leaseExpiresAt) <= world.clock.now)
            ) {
              r.row.status = "failed";
              r.row.errorCode = "run_expired";
              r.row.usage.usageEstimated = true;
              r.row.leaseExpiresAt = null;
              expired++;
            }
          const victims = [...world.runs]
            .filter(
              ([, r]) =>
                r.tenantId === scope.tenantId &&
                r.row.status !== "running" &&
                r.row.createdAt < before,
            )
            .slice(0, batchSize)
            .map(([id]) => id);
          const oldMessageCount = world.messages.length;
          world.messages = world.messages.filter(
            (m) => m.tenantId !== scope.tenantId || !victims.includes(m.runId),
          );
          for (const id of victims) world.runs.delete(id);
          const guards = world.guardrailEvents
            .filter((g) => g.tenantId === scope.tenantId && g.at < before)
            .slice(0, batchSize);
          world.guardrailEvents = world.guardrailEvents.filter(
            (g) => !guards.includes(g),
          );
          const conv = [...world.conversations]
            .filter(
              ([id, c]) =>
                c.tenantId === scope.tenantId &&
                c.row.createdAt < before &&
                !world.messages.some((m) => m.conversationId === id) &&
                ![...world.runs.values()].some(
                  (r) => r.row.conversationId === id,
                ),
            )
            .slice(0, batchSize);
          for (const [id] of conv) world.conversations.delete(id);
          return {
            expired,
            runs: victims.length,
            messages: oldMessageCount - world.messages.length,
            guards: guards.length,
            conversations: conv.length,
          };
        },
      }),
    };
    this.conversations = {
      forTenant: (scope) => new FakeConversationStore(world, scope),
    };
    this.entities = graphLegs.entities;
    this.graph = graphLegs.graph;
    this.documents = {
      forTenant: (scope: TenantScope) => new FakeDocumentStore(world, scope),
    };
    this.jobs = {
      forTenant: (scope: TenantScope) => new FakeJobStore(world, scope),
    };
    this.usage = {
      forTenant: (scope: TenantScope) => new FakeUsageStore(world, scope),
    };
    this.embeddingSpaces = new FakeEmbeddingSpaces(world);
    this.vector = {
      forTenant: (scope: TenantScope) => new FakeVectorIndex(world, scope),
    };
    this.lexical = {
      forTenant: (scope: TenantScope) => new FakeLexicalIndex(world, scope),
    };
    this.hydrator = {
      forTenant: (scope: TenantScope) => new FakeHydrator(world, scope),
    };
    this.health = new FakeHealth(world);
  }
}

// ---------------------------------------------------------------------------
// Objects, events, workflows
// ---------------------------------------------------------------------------

export class FakeObjectStore implements ObjectStore {
  constructor(private readonly world: FakeWorld) {}

  async presignPut(params: {
    key: string;
    contentType: string;
    sha256Hex: string;
    ttlSeconds: number;
  }): Promise<PresignedUpload> {
    this.world.calls.presign += 1;
    this.world.presigned.push({
      key: params.key,
      contentType: params.contentType,
      ttlSeconds: params.ttlSeconds,
    });
    const url = `https://r2.example/${params.key}?X-Amz-Expires=${params.ttlSeconds}&sig=fake`;
    return {
      url,
      method: "PUT",
      headers: { "content-type": params.contentType },
      expiresAt: new Date(
        this.world.clock.now + params.ttlSeconds * 1000,
      ).toISOString(),
    };
  }

  async head(key: string): Promise<{
    exists: boolean;
    sizeBytes: number;
    etag: string | null;
    contentType: string | null;
  }> {
    this.world.calls.head += 1;
    const object = this.world.objects.get(key);
    if (!object)
      return { exists: false, sizeBytes: 0, etag: null, contentType: null };
    return {
      exists: true,
      sizeBytes: object.bytes.byteLength,
      etag: `"${key.length.toString(16)}"`,
      contentType: object.contentType,
    };
  }

  async peek(key: string, bytes: number): Promise<Uint8Array | null> {
    this.world.calls.peek += 1;
    const object = this.world.objects.get(key);
    if (!object) return null;
    return object.bytes.slice(0, bytes);
  }
}

export class FakeEventPublisher implements EventPublisher {
  constructor(private readonly world: FakeWorld) {}

  async publish(message: EventsMessage): Promise<void> {
    this.world.published.push(message);
  }
}

export class FakeWorkflowStarter implements WorkflowStarter {
  constructor(private readonly world: FakeWorld) {}

  async startIngestion(
    params: IngestionWorkflowParams,
  ): Promise<{ instanceId: string }> {
    // Deterministic id, exactly like the real adapter (§4.5 A.4).
    const instanceId = `ingest:${params.versionId}`;
    this.world.startedWorkflows.push({ params, instanceId });
    return { instanceId };
  }
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface FakeEmbeddingOptions {
  provider?: string;
  model?: string;
  dims?: number;
  /** Throw to exercise the degradation ladder (§15.3). */
  failWith?: Error;
  /** Stall longer than a channel budget to exercise `withTimeout`. */
  delayMs?: number;
}

export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly space: {
    provider: string;
    model: string;
    dims: number;
    taskDoc: string;
    taskQuery: string;
  };
  readonly requests: Array<{ texts: readonly string[]; task: EmbeddingTask }> =
    [];

  constructor(
    private readonly world: FakeWorld,
    private readonly options: FakeEmbeddingOptions = {},
  ) {
    this.space = {
      provider: options.provider ?? "google",
      model: options.model ?? "gemini-embedding-001",
      dims: options.dims ?? 8,
      taskDoc: "RETRIEVAL_DOCUMENT",
      taskQuery: "RETRIEVAL_QUERY",
    };
  }

  async embed(
    texts: readonly string[],
    task: EmbeddingTask,
  ): Promise<{ vectors: number[][]; usage: EmbeddingUsage }> {
    this.world.calls.embed += 1;
    this.requests.push({ texts, task });
    if (this.options.failWith) throw this.options.failWith;
    if (this.options.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, this.options.delayMs));
    }
    const tokens = texts.reduce(
      (sum, t) => sum + Math.max(1, Math.ceil(t.length / 4)),
      0,
    );
    return {
      vectors: texts.map((t) => fakeVector(t, this.space.dims)),
      usage: {
        provider: this.space.provider,
        model: this.space.model,
        tokens,
        cached: false,
      },
    };
  }
}

export class FakeLlmProvider implements LlmProvider {
  readonly requests: LlmRequest[] = [];

  constructor(
    private readonly world: FakeWorld,
    private readonly respond: (req: LlmRequest) => string = () => "ok",
  ) {}

  async generate(req: LlmRequest): Promise<LlmResult> {
    this.world.calls.llm += 1;
    this.requests.push(req);
    const text = this.respond(req);
    return {
      text,
      provider: "google",
      model: req.model,
      inputTokens: Math.ceil(req.prompt.length / 4),
      outputTokens: Math.ceil(text.length / 4),
      cached: false,
      finishReason: "STOP",
    };
  }
}

// ---------------------------------------------------------------------------
// Seeds
// ---------------------------------------------------------------------------

export const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"

/** Put a fake PDF in the object store so `complete` succeeds. */
export function seedPdfObject(
  world: FakeWorld,
  key: string,
  sizeBytes = 2048,
  contentType = "application/pdf",
): void {
  const bytes = new Uint8Array(sizeBytes);
  bytes.set(PDF_MAGIC.subarray(0, Math.min(PDF_MAGIC.length, sizeBytes)));
  world.objects.set(key, { bytes, contentType });
}

/** Put a NON-PDF object in the store to exercise the magic-byte rejection. */
export function seedTextObject(
  world: FakeWorld,
  key: string,
  sizeBytes = 64,
): void {
  const bytes = new Uint8Array(sizeBytes);
  bytes.set(
    new TextEncoder().encode("not a pdf").subarray(0, Math.min(9, sizeBytes)),
  );
  world.objects.set(key, { bytes, contentType: "text/plain" });
}

export function seedDocument(
  world: FakeWorld,
  params: {
    tenantId: string;
    documentId: string;
    versionId: string;
    title: string;
    visibility?: DocumentVisibility;
    acl?: AclPrincipal[];
    status?: DocumentStatus;
    /**
     * Seeds §7.2's `graph_pending` state on the version: searchable, but with no
     * Neo4j projection (ADR-0017). Tests assert the detail read reports the gap.
     */
    graphPending?: boolean;
    graphErrorCode?: string | null;
    chunks?: Array<{
      id: string;
      text: string;
      flags?: string[];
      isActive?: boolean;
      /**
       * §8.4 builds the rerank view from `section_path` + text, so tests that
       * assert on the view need to be able to seed one.
       */
      sectionPath?: string | null;
      pageStart?: number | null;
      pageEnd?: number | null;
    }>;
  },
): void {
  const at = now(world);
  world.documents.set(params.documentId, {
    row: {
      id: params.documentId,
      tenantId: params.tenantId,
      title: params.title,
      mimeType: "application/pdf",
      language: "en",
      visibility: params.visibility ?? "tenant",
      status: params.status ?? "ready",
      currentVersionId: params.versionId,
      createdBy: USER_A,
      deletedAt: params.status === "deleted" ? at : null,
      createdAt: at,
      updatedAt: at,
    },
    acl: params.acl ?? [],
  });
  world.versions.set(params.versionId, {
    id: params.versionId,
    documentId: params.documentId,
    tenantId: params.tenantId,
    version: 1,
    r2Key: `tenants/${params.tenantId}/documents/${params.documentId}/v1/original.pdf`,
    sha256: "a".repeat(64),
    sizeBytes: 2048,
    pageCount: 3,
    status: params.status ?? "ready",
    isCurrent: true,
    embeddingSpaceId: "space_1",
    graphPending: params.graphPending ?? false,
    graphErrorCode: params.graphErrorCode ?? null,
  });
  for (const [ordinal, chunk] of (params.chunks ?? []).entries()) {
    world.chunks.push({
      id: chunk.id,
      tenantId: params.tenantId,
      documentId: params.documentId,
      versionId: params.versionId,
      ordinal,
      text: chunk.text,
      sectionPath: chunk.sectionPath ?? null,
      pageStart: chunk.pageStart ?? 1,
      pageEnd: chunk.pageEnd ?? 1,
      contentHash: `hash_${chunk.id}`,
      flags: chunk.flags ?? [],
      isActive: chunk.isActive ?? true,
      embedding: fakeVector(chunk.text),
    });
  }
}

export function scopeFor(
  params: {
    tenantId?: string;
    userId?: string;
    role?: string;
    requestId?: string;
  } = {},
): TenantScope {
  const role = params.role ?? "admin";
  return {
    tenantId: params.tenantId ?? TENANT_A,
    userId: params.userId ?? USER_A,
    role,
    roles: [role],
    plan: "free",
    requestId: params.requestId ?? "req_test",
  };
}

// ---------------------------------------------------------------------------
// Phase 2: reranking and the graph channel (§8.1, §8.4)
// ---------------------------------------------------------------------------

export interface FakeRerankerOptions {
  /**
   * Scores to return, given the query and the rerank VIEWS the module built.
   * Defaults to reversing the incoming order, which is enough to prove the
   * module really re-sorted rather than echoing hydration order.
   */
  scoresFor?: (
    query: string,
    candidates: ReadonlyArray<{ id: string; text: string }>,
  ) => Array<{ id: string; score: number }>;
  /** Throw for the first N calls — simulates an error rather than a timeout. */
  failCalls?: number;
  /** Report spend so §14.3 metering can be asserted. Omit for a free reranker. */
  usage?: {
    provider: string;
    model: string;
    inputTokens: number;
    cached?: boolean;
  };
  adapter?: RerankerAdapterName;
}

/**
 * A reranker test double that records the VIEWS it was given.
 *
 * Recording the text matters: §8.4 requires a rerank view (section_path + ≤ 400
 * tokens), not the chunk's full text, and that is only checkable from inside the
 * adapter.
 */
export class FakeReranker implements Reranker {
  readonly calls: Array<{
    query: string;
    candidates: ReadonlyArray<{ id: string; text: string }>;
    topK: number;
    timeoutMs: number;
  }> = [];
  readonly adapter: RerankerAdapterName;
  private failures: number;

  constructor(private readonly options: FakeRerankerOptions = {}) {
    this.adapter = options.adapter ?? "workers_ai";
    this.failures = options.failCalls ?? 0;
  }

  async rerank(params: {
    query: string;
    candidates: readonly RerankCandidate[];
    topK: number;
    timeoutMs: number;
  }): Promise<RerankResult> {
    this.calls.push({
      query: params.query,
      candidates: params.candidates.map((c) => ({ id: c.id, text: c.text })),
      topK: params.topK,
      timeoutMs: params.timeoutMs,
    });
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("reranker unavailable");
    }
    const scores = this.options.scoresFor
      ? this.options.scoresFor(params.query, params.candidates)
      : [...params.candidates]
          .reverse()
          .map((c, i) => ({ id: c.id, score: 0.9 - i * 0.1 }));
    return {
      scores,
      ...(this.options.usage ? { usage: this.options.usage } : {}),
    };
  }
}

export interface FakeEntityLinkerOptions {
  entities?: LinkedEntity[];
  failCalls?: number;
}

export class FakeEntityLinker implements EntityLinker {
  readonly calls: Array<{
    query: string;
    embedding?: readonly number[];
    k: number;
  }> = [];
  private failures: number;

  constructor(
    private readonly scope: TenantScope,
    private readonly options: FakeEntityLinkerOptions = {},
  ) {
    this.failures = options.failCalls ?? 0;
  }

  async link(params: {
    query: string;
    embedding?: readonly number[];
    k: number;
  }): Promise<LinkedEntity[]> {
    this.calls.push(params);
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("entity linking failed");
    }
    // Default: one entity per call, tenant-scoped, so the graph leg has something
    // to ask about. Tests that want "nothing linked" pass an empty list.
    return (
      this.options.entities ?? [
        {
          id: `ent_${this.scope.tenantId.slice(0, 8)}_1`,
          type: "Concept",
          name: "refund policy",
          matchedBy: "both",
          score: 0.82,
        },
      ]
    );
  }
}

export interface FakeGraphIndexOptions {
  hits?: ScoredId[];
  evidenceIds?: string[];
  failCalls?: number;
}

/**
 * A graph-api double. Records every call so tests can assert the template, the
 * hop cap and — importantly — that NO query text was ever handed to Neo4j.
 */
export class FakeGraphIndex implements GraphIndex {
  readonly calls: Array<{
    entityIds: readonly string[];
    template: GraphTemplate;
    hops?: number;
    k: number;
    requestId?: string;
  }> = [];
  private failures: number;

  constructor(
    private readonly scope: TenantScope,
    private readonly options: FakeGraphIndexOptions = {},
  ) {
    this.failures = options.failCalls ?? 0;
  }

  async retrieve(params: {
    entityIds: readonly string[];
    template: GraphTemplate;
    hops?: number;
    k: number;
    requestId?: string;
  }): Promise<GraphRetrievalResult> {
    this.calls.push(params);
    if (this.failures > 0) {
      this.failures -= 1;
      // What a dead Neo4j looks like from the Worker: the client throws (§5.3).
      throw new Error("graph-api retrieve failed: HTTP 503");
    }
    return {
      hits: this.options.hits ?? [],
      evidenceIds: this.options.evidenceIds ?? [],
    };
  }
}
