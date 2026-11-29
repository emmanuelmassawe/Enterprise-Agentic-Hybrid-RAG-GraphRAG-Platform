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
    stage: string;
    tier: number;
    action: string;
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

export type PolicyName =
  | "plans"
  | "hitl"
  | "retrieval"
  | "guardrails"
  | "prices"
  | "email"
  | "ingestion";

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
  if (ok) return [];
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
