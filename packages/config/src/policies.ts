import Ajv2020 from "ajv/dist/2020.js";
import { parse as parseYaml } from "yaml";

/**
 * Policy-as-data loaders (agent.md §4.4 rule 7, §17 rule 11). Policies live
 * in versioned `policies/*.yaml`, are validated against JSON Schemas in CI
 * (`policy:check`), and loaded at startup. No policy constants in code.
 */

export interface PlanLimits {
  queriesPerMinute: number;
  tokensPerDay: number;
  documents: number;
  storageBytes: number;
  concurrentIngestions: number;
  features: {
    graph: boolean;
    rerank: boolean;
    strictGuard: boolean;
  };
}

export interface Plan {
  name: string;
  limits: PlanLimits;
}

export interface PlansPolicy {
  version: number;
  plans: Plan[];
}

export interface HitlTierPolicy {
  tier: string;
  requiresApproval: boolean;
  requiresSecondApprover: boolean;
  requiresStepUpAuth: boolean;
  expiryHours: number;
}

export interface HitlPolicy {
  readOnlyTools: Record<
    "search_knowledge" | "graph_explore" | "get_chunks" | "list_documents",
    "T0" | "T1" | "T2" | "T3"
  >;
  version: number;
  tiers: HitlTierPolicy[];
  escalation: {
    guardFlag: boolean;
    injectionSuspected: boolean;
    firstTimeRecipient: boolean;
    externalDomain: boolean;
    bulkThreshold: number;
    lowConfidence: boolean;
  };
}

export interface RetrievalPolicy {
  version: number;
  vectorK: number;
  annCandidateMultiplier: number;
  bm25K: number;
  graphK: number;
  rrfK: number;
  fusionTopN: number;
  rerankTopK: number;
  maxContextTokens: number;
  earlyAbstainScore: number;
  /** §8.4: rerank views are `section_path` + this many tokens, never full text. */
  rerankViewTokens: number;
  /** §8.4 MMR: 1 = pure relevance, 0 = pure diversity. */
  mmrLambda: number;
  /** §8.1: how many entities to link in Neon before calling graph-api. */
  entityLinkK: number;
  /** §8.1: `paths` is capped at 4 hops. */
  graphHops: number;
  routeWeights: Record<string, { vector: number; bm25: number; graph: number }>;
  /** Gemini task type for query embeddings; must pair with ingestion's (§6.1). */
  queryEmbeddingTask: string;
  /** Per-step budgets (§8.1, §15.2): a missed budget degrades, never fails. */
  timeouts: {
    embedMs: number;
    vectorMs: number;
    bm25Ms: number;
    graphMs: number;
    /** §8.4: rerank hard timeout, then fall back to RRF order. */
    rerankMs: number;
    hydrateMs: number;
    totalMs: number;
  };
  /**
   * Circuit breakers (§15.2 rule 8, §16.2). Data, not code constants (§17 rule 8):
   * the cool-down that suits a 400 ms graph call is not the one that suits a
   * 300 ms rerank.
   */
  breakers: {
    graph: { failureThreshold: number; coolDownMs: number };
    rerank: { failureThreshold: number; coolDownMs: number };
  };
  /** Cache TTLs (§8.5); values are ids/scores only, never text. */
  cache: {
    queryEmbeddingTtlS: number;
    retrievalIdsTtlS: number;
    snippetChars: number;
  };
}

export interface GuardrailsPolicy {
  version: number;
  guards: Array<{
    id: string;
    stage: "input" | "ingest" | "retrieval" | "output" | "tool";
    tier: 0 | 1 | 2;
    action: "allow" | "flag" | "redact" | "block" | "escalate";
    failOpen: boolean;
  }>;
  tier1InvocationRateMax: number;
  falsePositiveRateMax: number;
}

export interface PricesPolicy {
  version: number;
  currency: string;
  reviewedAt: string;
  prices: Array<{
    provider: string;
    model: string;
    unit: string;
    microUsdPerUnit: number;
  }>;
}

export interface EmailPolicy {
  version: number;
  requireApproval: boolean;
  allowedDomains: string[];
  maxRecipientsPerEmail: number;
  maxEmailsPerDayPerTenant: number;
}

/** Ingestion tuning (agent.md §7.2-§7.4, §10.4): policies/ingestion.yaml. */
export interface IngestionPolicy {
  version: number;
  parse: {
    minTextCharsPerPage: number;
    maxPages: number;
    maxBytes: number;
    requirePdfMagic: boolean;
  };
  chunking: {
    splitOnHeadings: boolean;
    targetTokensMin: number;
    targetTokensMax: number;
    overlapFraction: number;
    maxChunksPerDocument: number;
  };
  embedding: {
    task: string;
    dims: number;
    normalize: boolean;
    truncateDims: boolean;
    batchSize: number;
    reuseByContentHash: boolean;
  };
  scan: {
    quarantineFlag: string;
    maxFlagsPerChunk: number;
    injectionPatterns: string[];
    secretPatterns: string[];
    piiPatterns: string[];
  };
  retry: {
    maxAttempts: number;
    backoffBaseMs: number;
    backoffMaxMs: number;
    transientErrorCodes: string[];
  };
  worker: {
    maxConcurrentDocuments: number;
    visibilityTimeoutS: number;
    heartbeatS: number;
    pollIdleMs: number;
    pollBusyMs: number;
  };
}

/** One §9.2 budget set. Degraded mode swaps in a smaller one (§15.3). */
export interface AgentBudget {
  maxSteps: number;
  maxRetrievalRounds: number;
  maxLlmCalls: number;
  maxInputTokens: number;
  wallTimeMs: number;
  maxToolCalls: number;
  /** §14.4 per-run cost cap, in integer micro-USD. */
  maxCostMicroUsd: number;
}

/** Agent-loop tuning (agent.md §8.7, §9.1-§9.6, §10.3, §15.1): policies/agent.yaml. */
export interface AgentPolicy {
  version: number;
  safety: { model: string; timeoutMs: number; maxOutputTokens: number };
  execution: {
    controlOutputTokens: number;
    inputOverheadTokens: number;
    retrievalTimeoutMs: number;
    hydrateTimeoutMs: number;
    maxQueryChars: number;
    maxEvidenceChunks: number;
    maxContextChars: number;
    maxAnswerChars: number;
  };
  router: {
    model: string;
    timeoutMs: number;
    /** §8.7: uncertain or rate-limited ⇒ this route. */
    uncertainRoute: "lookup";
    minConfidence: number;
    heuristicShortCircuit: boolean;
    maxHeuristicChars: number;
  };
  budgets: AgentBudget;
  degradedBudgets: AgentBudget;
  grade: {
    sufficientScore: number;
    ambiguousBandLow: number;
    model: string;
    timeoutMs: number;
    maxClaims: number;
  };
  synthesize: {
    model: string;
    ttftTimeoutMs: number;
    timeoutMs: number;
    maxOutputTokens: number;
    temperature: number;
    citationFormat: string;
    stream: boolean;
  };
  verify: {
    model: string;
    timeoutMs: number;
    maxClaimsPerRun: number;
    reviseOnce: boolean;
    minGroundedFraction: number;
  };
  abstain: {
    minConfidence: number;
    whenNoEvidence: boolean;
  };
  /** §10.3 generation stage: spotlighting + canary. */
  prompts: {
    boundaryTokenChars: number;
    canaryTokenChars: number;
    instructionsAfterData: boolean;
    maxUntrustedCharsPerChunk: number;
  };
  conversation: {
    maxConcurrentRuns: number;
    completionGraceMs: number;
    maxTurnsBeforeSummary: number;
    historyTurns: number;
    recentTurns: number;
    memoryChars: number;
    summaryChars: number;
    turnChars: number;
    maxMemoryEvidence: number;
    streamChunkChars: number;
    maxDepth: number;
    summaryModel: string;
  };
  retention: { days: number; batchSize: number; maxBatches: number };
  fallback: {
    enabled: boolean;
    maxPassages: number;
    maxChars: number;
    retryAfterSeconds: number;
  };
  /** §9.5 answer review-queue triggers. */
  review: {
    confidenceThreshold: number;
    sampleRate: number;
    onGuardFlag: boolean;
    onNegativeFeedback: boolean;
  };
  /** §15.1 targets to measure against, not guarantees. */
  latency: {
    ttftMs: number;
    inputGuardsMs: number;
    routeEmbedMs: number;
    retrievalMs: number;
    graphMs: number;
    fusionHydrateMs: number;
    rerankMs: number;
    finalHydrateMs: number;
    llmTtftMs: number;
  };
}

export type PolicyName =
  | "plans"
  | "hitl"
  | "retrieval"
  | "guardrails"
  | "prices"
  | "email"
  | "ingestion"
  | "agent";

const ajv = new Ajv2020({ strict: true });

/**
 * Validate a parsed policy document against its JSON Schema.
 * Returns a list of human-readable errors (empty = valid).
 */
export function validatePolicy(
  name: PolicyName,
  doc: unknown,
  schema: unknown,
): string[] {
  const validate = ajv.compile(schema as object);
  const ok = validate(doc);
  if (ok) {
    if (name !== "agent") return [];
    // Cross-field invariants are not expressible in portable JSON Schema.
    // This cast follows successful schema validation, never raw YAML parsing.
    const policy = doc as AgentPolicy;
    const errors: string[] = [];
    for (const key of Object.keys(policy.budgets) as (keyof AgentBudget)[]) {
      if (policy.degradedBudgets[key] > policy.budgets[key])
        errors.push(
          `agent: /degradedBudgets/${key} must not exceed normal budget`,
        );
    }
    if (policy.grade.ambiguousBandLow > policy.grade.sufficientScore)
      errors.push(
        "agent: /grade/ambiguousBandLow must not exceed sufficientScore",
      );
    if (policy.synthesize.ttftTimeoutMs > policy.synthesize.timeoutMs)
      errors.push(
        "agent: synthesis TTFT timeout must not exceed completion timeout",
      );
    if (
      policy.conversation.recentTurns >
        policy.conversation.maxTurnsBeforeSummary ||
      policy.conversation.maxTurnsBeforeSummary >
        policy.conversation.historyTurns
    )
      errors.push(
        "agent: conversation recent/summary/history thresholds must be ordered",
      );
    if (policy.conversation.summaryChars >= policy.conversation.memoryChars)
      errors.push("agent: summary must leave room for recent turns");
    if (
      policy.conversation.maxMemoryEvidence <=
      policy.execution.maxEvidenceChunks
    )
      errors.push(
        "agent: memory evidence cap must leave room for fresh evidence",
      );
    return errors;
  }
  return (validate.errors ?? []).map(
    (e) => `${name}: ${e.instancePath || "/"} ${e.message ?? "invalid"}`,
  );
}

export function parsePolicyYaml<T>(yamlText: string): T {
  return parseYaml(yamlText) as T;
}

export function findPlan(policy: PlansPolicy, name: string): Plan | undefined {
  return policy.plans.find((p) => p.name === name);
}
