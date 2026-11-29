import { CircuitBreaker } from "@platform/core";
import { createLogger, type Logger } from "@platform/observability";
import { MemoryCacheStore } from "../adapters/cache-kv.js";
import { PolicyPriceBook } from "../adapters/pricing.js";
import type { ApiDeps, ApiPolicies } from "../deps.js";
import { loadPolicies } from "../deps.js";
import type { ApiEnv } from "../env.js";
import { RequestMeter } from "../modules/metering/meter.js";
import { QuotaGovernor } from "../quota-governor.js";
import type { CacheStore, EmbeddingProvider, LlmProvider, Reranker } from "../ports/index.js";
import { NoopReranker } from "../adapters/reranker.js";
import {
  FakeBackend,
  FakeEmbeddingProvider,
  FakeEventPublisher,
  FakeLlmProvider,
  FakeObjectStore,
  FakeWorkflowStarter,
  createWorld,
  type FakeWorld,
} from "./fakes.js";

/**
 * Test dependency container: real policy data + real use-case code, fake
 * adapters. Everything a Phase 1 route touches is in memory, so tests are
 * deterministic, offline and fast (§17 rule 1: modules depend on ports).
 */

export const TEST_GATEWAY_SECRET = "test-signing-secret-0123456789";

export function testEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    ENVIRONMENT: "dev",
    LLM_TIER: "paid",
    GATEWAY_SIGNING_SECRET: TEST_GATEWAY_SECRET,
    DATABASE_URL: "postgres://fake",
    R2_ACCOUNT_ID: "acct",
    R2_ACCESS_KEY_ID: "key",
    R2_SECRET_ACCESS_KEY: "secret",
    R2_BUCKET: "bucket",
    AI_GATEWAY_BASE_URL: "https://gateway.ai.cloudflare.com/v1/acct/gw",
    GEMINI_API_KEY: "fake-key",
    EMBED_MODEL: "gemini-embedding-001",
    EMBED_DIMS: "8",
    ...overrides,
  };
}

export interface TestDeps {
  deps: ApiDeps;
  world: FakeWorld;
  embeddings: FakeEmbeddingProvider;
  llm: FakeLlmProvider;
  cache: CacheStore;
  logger: Logger;
  policies: ApiPolicies;
  /**
   * The same breakers `deps` holds, exposed so a test can force one open (or
   * assert it opened) without reaching through the container.
   */
  graphBreaker: CircuitBreaker;
  rerankBreaker: CircuitBreaker;
}

export interface CreateTestDepsOptions {
  world?: FakeWorld;
  embeddings?: EmbeddingProvider;
  llm?: LlmProvider;
  cache?: CacheStore;
  env?: Partial<ApiEnv>;
  /** Silence log output; pass a sink to assert on structured logs. */
  logSink?: (line: string) => void;
  policies?: ApiPolicies;
  /**
   * Defaults to the noop reranker, matching a deployment that has not configured
   * one: fused order preserved, nothing degraded, no spend.
   */
  reranker?: Reranker;
  backend?: ApiDeps["backend"];
}

export function createTestDeps(options: CreateTestDepsOptions = {}): TestDeps {
  const world = options.world ?? createWorld();
  const logger = createLogger({ service: "api-test" }, options.logSink ?? (() => {}));
  const policies = options.policies ?? loadPolicies();
  const cache = options.cache ?? new MemoryCacheStore(() => world.clock.now);
  const embeddings =
    (options.embeddings as FakeEmbeddingProvider | undefined) ??
    new FakeEmbeddingProvider(world, { dims: 8 });
  const llm = (options.llm as FakeLlmProvider | undefined) ?? new FakeLlmProvider(world);
  const prices = new PolicyPriceBook(policies.prices);
  const events = new FakeEventPublisher(world);

  const env = testEnv(options.env);
  // Real breakers on the fake clock: §15.2's cool-down is time-based, and a
  // test that advances `world.clock` should see one open and half-open exactly
  // as production would.
  const graphBreaker = new CircuitBreaker(
    policies.retrieval.breakers.graph,
    () => world.clock.now,
  );
  const rerankBreaker = new CircuitBreaker(
    policies.retrieval.breakers.rerank,
    () => world.clock.now,
  );
  const deps: ApiDeps = {
    env,
    logger,
    policies,
    backend: options.backend ?? new FakeBackend(world),
    objects: new FakeObjectStore(world),
    cache,
    embeddings,
    llm,
    events,
    workflows: new FakeWorkflowStarter(world),
    prices,
    // Generous but REAL governor: quota logic is exercised by its own tests,
    // and route tests must not trip a limit by accident.
    quota: new QuotaGovernor({
      limits: { rpm: 10_000, tpm: 10_000_000, rpd: 10_000_000 },
      share: 1,
      now: () => world.clock.now,
    }),
    presignTtlSeconds: 900,
    createMeter: (scope) => new RequestMeter(scope, prices, events, () => new Date(world.clock.now)),
    reranker: options.reranker ?? new NoopReranker(),
    graphBreaker,
    rerankBreaker,
  };

  return {
    deps,
    world,
    embeddings,
    llm,
    cache,
    logger,
    policies,
    graphBreaker,
    rerankBreaker,
  };
}
