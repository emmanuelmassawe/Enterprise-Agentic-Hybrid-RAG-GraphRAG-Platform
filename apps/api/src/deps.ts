import type {
  AgentPolicy,
  HitlPolicy,
  GuardrailsPolicy,
  IngestionPolicy,
  PlansPolicy,
  PricesPolicy,
  RetrievalPolicy,
} from "@platform/config";
import type { EmbeddingTask } from "@platform/contracts";
import { EMBEDDING_TASKS } from "@platform/contracts";
import { createLogger, type Logger } from "@platform/observability";
import type { ApiEnv } from "./env.js";
import { num } from "./env.js";
import policies from "./policies.json" with { type: "json" };
import { createNeonBackend } from "./adapters/neon/index.js";
import { createGraphApiFactory } from "./adapters/graph-api/client.js";
import { createReranker, type AiRun } from "./adapters/reranker.js";
import { PolicyPriceBook } from "./adapters/pricing.js";
import { R2ObjectStore } from "./adapters/r2.js";
import { KvCacheStore, MemoryCacheStore } from "./adapters/cache-kv.js";
import { QueueEventPublisher } from "./adapters/queues.js";
import { CloudflareWorkflowStarter } from "./adapters/workflow.js";
import {
  GeminiEmbeddingProvider,
  GeminiLlmProvider,
  type GeminiConfig,
} from "./adapters/gemini.js";
import {
  GuardedEmbeddingProvider,
  GuardedLlmProvider,
  QuotaGovernedEmbeddingProvider,
  QuotaGovernedLlmProvider,
} from "./adapters/guarded.js";
import { QuotaGovernor } from "./quota-governor.js";
import { RequestMeter } from "./modules/metering/meter.js";
import { CircuitBreaker } from "@platform/core";
import type {
  Backend,
  CacheStore,
  EmbeddingProvider,
  EventPublisher,
  LlmProvider,
  ObjectStore,
  PriceBook,
  Reranker,
  TenantScope,
  WorkflowStarter,
} from "./ports/index.js";

/**
 * Dependency container (agent.md §18 module rule: routes → modules → core →
 * ports → adapters). Routes receive this object; tests substitute fakes.
 */

export interface ApiPolicies {
  hitl: HitlPolicy;
  agent: AgentPolicy;
  guardrails: GuardrailsPolicy;
  retrieval: RetrievalPolicy;
  ingestion: IngestionPolicy;
  plans: PlansPolicy;
  prices: PricesPolicy;
}

export interface ApiDeps {
  env: ApiEnv;
  logger: Logger;
  backend: Backend;
  objects: ObjectStore;
  cache: CacheStore;
  embeddings: EmbeddingProvider;
  llm: LlmProvider;
  events: EventPublisher;
  workflows: WorkflowStarter;
  prices: PriceBook;
  quota: QuotaGovernor;
  policies: ApiPolicies;
  presignTtlSeconds: number;
  createMeter(scope: TenantScope): RequestMeter;

  /**
   * Phase 2 retrieval stages. Optional so a deployment without a reranker or
   * without graph-api still serves search — both are §15.3 ladder rungs, not
   * requirements. `createApiDeps` ALWAYS sets a reranker (noop by default), so
   * "unset" only happens in tests that deliberately omit it.
   */
  reranker?: Reranker;
  /**
   * Per-process breaker state (§15.2 rule 8). Created once here, not per request:
   * a breaker only works if every request in the isolate shares it.
   */
  graphBreaker?: CircuitBreaker;
  rerankBreaker?: CircuitBreaker;
}

/** Fail fast with the *names* of missing config — never the values (§0.1). */
export class MissingConfigError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(`missing required config: ${missing.join(", ")}`);
    this.name = "MissingConfigError";
  }
}

/**
 * Narrow a policy-declared embedding task type. Policy files are data, so a
 * typo must fail at boot with the offending key — not silently degrade recall
 * by embedding documents and queries into different spaces (§6.1 invariant).
 */
export function embeddingTask(value: string, policyKey: string): EmbeddingTask {
  const known = EMBEDDING_TASKS as readonly string[];
  if (known.includes(value)) return value as EmbeddingTask;
  throw new MissingConfigError([`${policyKey} (unknown embedding task type)`]);
}

export function loadPolicies(bundle: unknown = policies): ApiPolicies {
  const doc = bundle as Record<string, unknown>;
  const required = [
    "retrieval",
    "ingestion",
    "plans",
    "prices",
    "agent",
    "guardrails",
    "hitl",
  ] as const;
  const missing = required.filter((name) => !doc[name]);
  if (missing.length > 0)
    throw new MissingConfigError(missing.map((m) => `policies.${m}`));
  return {
    agent: doc.agent as AgentPolicy,
    hitl: doc.hitl as HitlPolicy,
    guardrails: doc.guardrails as GuardrailsPolicy,
    retrieval: doc.retrieval as RetrievalPolicy,
    // `ingestion.yaml` is bundled for the api Worker's upload caps/retry knobs;
    // the Python service reads the same file from disk (§7.2).
    ingestion: doc.ingestion as IngestionPolicy,
    plans: doc.plans as PlansPolicy,
    prices: doc.prices as PricesPolicy,
  };
}

export interface CreateDepsOptions {
  env: ApiEnv;
  logger?: Logger;
  /** Test/dev overrides; production passes none. */
  overrides?: Partial<
    Omit<ApiDeps, "env" | "logger" | "policies" | "createMeter">
  >;
}

export function createApiDeps(options: CreateDepsOptions): ApiDeps {
  const { env } = options;
  const logger =
    options.logger ??
    createLogger({ service: "api", environment: env.ENVIRONMENT });
  const loaded = loadPolicies();
  const overrides = options.overrides ?? {};

  const missing: string[] = [];
  if (!env.DATABASE_URL) missing.push("DATABASE_URL");
  if (!env.R2_ACCOUNT_ID) missing.push("R2_ACCOUNT_ID");
  if (!env.R2_ACCESS_KEY_ID) missing.push("R2_ACCESS_KEY_ID");
  if (!env.R2_SECRET_ACCESS_KEY) missing.push("R2_SECRET_ACCESS_KEY");
  if (!env.R2_BUCKET) missing.push("R2_BUCKET");
  if (!env.GEMINI_API_KEY) missing.push("GEMINI_API_KEY");
  if (!env.AI_GATEWAY_BASE_URL) missing.push("AI_GATEWAY_BASE_URL");
  // Model ids are config, never code defaults: names rotate quickly (§3.5).
  if (!env.EMBED_MODEL) missing.push("EMBED_MODEL");
  if (missing.length > 0 && Object.keys(overrides).length === 0) {
    throw new MissingConfigError(missing);
  }

  const quota =
    overrides.quota ??
    new QuotaGovernor({
      limits: {
        rpm: num(env.QUOTA_RPM, 15, "QUOTA_RPM"),
        tpm: num(env.QUOTA_TPM, 1_000_000, "QUOTA_TPM"),
        rpd: num(env.QUOTA_RPD, 1500, "QUOTA_RPD"),
      },
      share: num(env.INTERACTIVE_SHARE, 0.6, "INTERACTIVE_SHARE"),
    });

  const embedDims = num(
    env.EMBED_DIMS,
    loaded.ingestion.embedding.dims,
    "EMBED_DIMS",
  );
  const geminiConfig: GeminiConfig = {
    baseUrl: env.AI_GATEWAY_BASE_URL ?? "",
    apiKey: env.GEMINI_API_KEY ?? "",
    embedModel: env.EMBED_MODEL ?? "",
    embedDims,
    taskDoc: embeddingTask(
      loaded.ingestion.embedding.task,
      "ingestion.embedding.task",
    ),
    taskQuery: embeddingTask(
      loaded.retrieval.queryEmbeddingTask,
      "retrieval.queryEmbeddingTask",
    ),
    batchSize: loaded.ingestion.embedding.batchSize,
  };

  const guardCheck = {
    environment: env.ENVIRONMENT,
    llmTier: env.LLM_TIER,
    allowFreeTierRealData: env.ALLOW_FREE_TIER_REAL_DATA === "true",
  };

  const embeddings: EmbeddingProvider =
    overrides.embeddings ??
    new QuotaGovernedEmbeddingProvider(
      new GuardedEmbeddingProvider(
        new GeminiEmbeddingProvider(geminiConfig),
        guardCheck,
      ),
      quota,
    );

  const llm: LlmProvider =
    overrides.llm ??
    new QuotaGovernedLlmProvider(
      new GuardedLlmProvider(new GeminiLlmProvider(geminiConfig), guardCheck),
      quota,
    );

  // ── Phase 2: graph-api and reranking (§5.3, §8.1, §8.4) ─────────────────
  // Both are OPTIONAL at composition time and mandatory in intent: a deployment
  // missing them still serves search, it just reports `degraded` for the stage it
  // could not run (§15.3). That is the difference between "not configured" and
  // "broken", and it is why neither is in the `missing` list above.
  const graphApi = createGraphApiFromEnv(env);

  const backend =
    overrides.backend ??
    createNeonBackend(env.DATABASE_URL ?? "", {
      lexicalAdapter: env.LEXICAL_ADAPTER ?? "tsvector",
      annCandidateMultiplier: loaded.retrieval.annCandidateMultiplier,
      // Wiring the graph factory here rather than in `routes/search.ts` keeps the
      // per-tenant client construction inside the adapters layer (§18).
      ...(graphApi ? { graph: graphApi } : {}),
    });

  // Per-isolate breaker state (§15.2 rule 8). `createApiDeps` runs once per
  // Worker isolate, so these are shared by every request that isolate serves —
  // which is the whole point: a breaker built per request would never open.
  const now = () => Date.now();
  const graphBreaker = new CircuitBreaker(loaded.retrieval.breakers.graph, now);
  const rerankBreaker = new CircuitBreaker(
    loaded.retrieval.breakers.rerank,
    now,
  );

  const deps: ApiDeps = {
    env,
    logger,
    policies: loaded,
    backend,
    objects:
      overrides.objects ??
      new R2ObjectStore({
        accountId: env.R2_ACCOUNT_ID ?? "",
        accessKeyId: env.R2_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? "",
        bucket: env.R2_BUCKET ?? "",
      }),
    cache:
      overrides.cache ??
      (env.CACHE ? new KvCacheStore(env.CACHE) : new MemoryCacheStore()),
    embeddings,
    llm,
    events:
      overrides.events ?? new QueueEventPublisher(env.EVENTS_QUEUE as Queue),
    workflows:
      overrides.workflows ??
      new CloudflareWorkflowStarter(env.INGESTION_WORKFLOW as Workflow),
    prices: overrides.prices ?? new PolicyPriceBook(loaded.prices),
    quota,
    presignTtlSeconds: num(env.R2_PRESIGN_TTL_S, 900, "R2_PRESIGN_TTL_S"),
    createMeter: (scope) => new RequestMeter(scope, deps.prices, deps.events),
    reranker:
      overrides.reranker ??
      createReranker({
        adapter: env.RERANKER_ADAPTER ?? "noop",
        ...(env.AI ? { aiRun: aiRunFrom(env.AI) } : {}),
        llm,
        model: env.RERANK_MODEL,
        listwiseModel: env.MODEL_JUDGE,
      }),
    graphBreaker: overrides.graphBreaker ?? graphBreaker,
    rerankBreaker: overrides.rerankBreaker ?? rerankBreaker,
  };
  return deps;
}

/**
 * Adapt the Workers AI binding to the narrow `AiRun` shape the reranker adapter
 * takes. `Ai.run` is overloaded per model family; the unknown-model overload
 * accepts and returns plain records, which is what a config-supplied model id
 * needs (§13 rule 4: model ids are data, never code).
 */
function aiRunFrom(ai: Ai): AiRun {
  return (model, inputs) =>
    ai.run(model as never, inputs as never) as Promise<unknown>;
}

/**
 * graph-api configuration (§5.3, §5.4).
 *
 * Returns `undefined` when the Tunnel hostname is not configured, so search runs
 * without a graph channel and says so. When the hostname IS configured the
 * credentials are not optional: §5.4 fails closed, and a graph-api call that
 * would 401 on every request is worse than no graph channel at all, because it
 * burns the 400 ms budget first. `GraphApiClient` itself throws on a missing
 * secret; this is the earlier, clearer check.
 */
function createGraphApiFromEnv(env: ApiEnv) {
  const baseUrl = env.GRAPH_API_URL;
  if (!baseUrl) return undefined;
  const jwtSecret = env.INTERNAL_JWT_SECRET;
  if (!jwtSecret) {
    throw new MissingConfigError([
      "INTERNAL_JWT_SECRET (required with GRAPH_API_URL)",
    ]);
  }
  const accessClientId = env.CF_ACCESS_CLIENT_ID;
  const accessClientSecret = env.CF_ACCESS_CLIENT_SECRET;
  if (env.ENVIRONMENT !== "dev" && (!accessClientId || !accessClientSecret)) {
    // dev talks to graph-api directly, with no Access policy in front of it
    // (`api/auth.py` skips the Access check only when `environment == "dev"`).
    throw new MissingConfigError([
      "CF_ACCESS_CLIENT_ID",
      "CF_ACCESS_CLIENT_SECRET",
    ]);
  }
  return createGraphApiFactory({
    baseUrl,
    jwtSecret,
    ...(accessClientId ? { accessClientId } : {}),
    ...(accessClientSecret ? { accessClientSecret } : {}),
  });
}
