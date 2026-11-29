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
  routeWeights: Record<string, { vector: number; bm25: number; graph: number }>;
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

export type PolicyName =
  | "plans"
  | "hitl"
  | "retrieval"
  | "guardrails"
  | "prices"
  | "email";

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
