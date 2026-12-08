import { sha256Hex } from "./normalize.js";
export type RiskTier = "T0" | "T1" | "T2" | "T3";
const TIERS: RiskTier[] = ["T0", "T1", "T2", "T3"];
const BASE = {
  search_knowledge: "T0",
  graph_explore: "T0",
  get_chunks: "T0",
  list_documents: "T0",
  request_document_ingestion: "T1",
  draft_email: "T1",
  send_email: "T2",
  request_document_deletion: "T3",
} as const;
export type ActionTool = keyof typeof BASE;
export interface HitlRules {
  tiers: readonly {
    tier: string;
    requiresApproval: boolean;
    requiresSecondApprover: boolean;
    requiresStepUpAuth: boolean;
    expiryHours: number;
  }[];
  readOnlyTools: Record<string, RiskTier>;
  escalation: {
    guardFlag: boolean;
    injectionSuspected: boolean;
    firstTimeRecipient: boolean;
    externalDomain: boolean;
    bulkThreshold: number;
    lowConfidence: boolean;
  };
}
export interface ActionRisk {
  guardFlag: boolean;
  injectionSuspected: boolean;
  firstTimeRecipient: boolean;
  externalDomain: boolean;
  bulkItems: number;
  lowConfidence: boolean;
}
export interface HitlDecision {
  tool: ActionTool;
  tier: RiskTier;
  requiresApproval: boolean;
  requiresSecondApprover: boolean;
  requiresStepUpAuth: boolean;
  expiresAt: number;
}
const fail = (): never => {
  throw new Error("action_policy_denied");
};
/** Policy/risk inputs are trusted application evidence, NEVER model-selected tiers. */
export function evaluateActionPolicy(
  tool: string,
  rules: HitlRules,
  risk: ActionRisk,
  now: number,
): HitlDecision {
  if (
    !Object.hasOwn(BASE, tool) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(risk.bulkItems) ||
    risk.bulkItems < 0
  )
    return fail();
  if (
    [
      risk.guardFlag,
      risk.injectionSuspected,
      risk.firstTimeRecipient,
      risk.externalDomain,
      risk.lowConfidence,
    ].some((v) => typeof v !== "boolean")
  )
    return fail();
  if (
    rules.tiers.length !== 4 ||
    new Set(rules.tiers.map((t) => t.tier)).size !== 4 ||
    !Number.isSafeInteger(rules.escalation.bulkThreshold) ||
    rules.escalation.bulkThreshold < 1
  )
    return fail();
  const action = tool as ActionTool;
  const floor = TIERS.indexOf(BASE[action]);
  const configured = floor === 0 ? rules.readOnlyTools[action] : BASE[action];
  const index = TIERS.indexOf(configured!);
  if (index < 0) return fail();
  const e = rules.escalation;
  if (
    [
      e.guardFlag,
      e.injectionSuspected,
      e.firstTimeRecipient,
      e.externalDomain,
      e.lowConfidence,
    ].some((v) => typeof v !== "boolean")
  )
    return fail();
  const escalated =
    (risk.guardFlag && e.guardFlag) ||
    (risk.injectionSuspected && e.injectionSuspected) ||
    (risk.firstTimeRecipient && e.firstTimeRecipient) ||
    (risk.externalDomain && e.externalDomain) ||
    (risk.lowConfidence && e.lowConfidence) ||
    risk.bulkItems > e.bulkThreshold;
  const tier =
    TIERS[Math.min(3, Math.max(floor, index) + (escalated ? 1 : 0))]!;
  const policy = rules.tiers.find((t) => t.tier === tier);
  if (
    !policy ||
    !Number.isFinite(policy.expiryHours) ||
    policy.expiryHours <= 0 ||
    ![
      policy.requiresApproval,
      policy.requiresSecondApprover,
      policy.requiresStepUpAuth,
    ].every((b) => typeof b === "boolean")
  )
    return fail();
  const expiresAt = now + policy.expiryHours * 3600000;
  if (!Number.isSafeInteger(expiresAt)) return fail();
  return {
    tool: action,
    tier,
    requiresApproval: TIERS.indexOf(tier) >= 2 || policy.requiresApproval,
    requiresSecondApprover: tier === "T3" || policy.requiresSecondApprover,
    requiresStepUpAuth: tier === "T3" || policy.requiresStepUpAuth,
    expiresAt,
  };
}
/** Small, plain JSON only. Stable key order; no toJSON/getter invocation or cycles. */
export function canonicalActionPayload(input: unknown): string {
  const seen = new Set<object>();
  let nodes = 0;
  function visit(value: unknown, depth: number): unknown {
    if (++nodes > 4096 || depth > 16) return fail();
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") {
      if (value.length > 65536) return fail();
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return fail();
      return value;
    }
    if (typeof value !== "object" || seen.has(value)) return fail();
    seen.add(value);
    let output: unknown;
    if (Array.isArray(value)) {
      if (
        value.length > 256 ||
        Reflect.ownKeys(value).length !== value.length + 1
      )
        return fail();
      const items: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        if (!descriptor || !("value" in descriptor)) return fail();
        items.push(visit(descriptor.value, depth + 1));
      }
      output = items;
    } else {
      if (![null, Object.prototype].includes(Object.getPrototypeOf(value)))
        return fail();
      const keys = Object.keys(value).sort();
      if (keys.length > 128 || Reflect.ownKeys(value).length !== keys.length)
        return fail();
      const result: Record<string, unknown> = Object.create(null);
      for (const key of keys) {
        if (["__proto__", "constructor", "prototype"].includes(key))
          return fail();
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !("value" in descriptor)) return fail();
        result[key] = visit(descriptor.value, depth + 1);
      }
      output = result;
    }
    seen.delete(value);
    return output;
  }
  const text = JSON.stringify(visit(input, 0));
  if (text.length > 65536) return fail();
  return text;
}
export async function actionPayloadHash(
  tenantId: string,
  tool: ActionTool,
  payload: unknown,
): Promise<string> {
  if (!tenantId || !Object.hasOwn(BASE, tool)) return fail();
  return sha256Hex(canonicalActionPayload({ tenantId, tool, payload }));
}
/** Validation primitive only; not a dispatcher, approval API or workflow.
 * Evidence MUST come from durable, reauthenticated server-side identities.
 * A client boolean saying "stepUpVerified" is not evidence.
 */
export async function assertApprovalExecutable(input: {
  tenantId: string;
  approvalTenantId: string;
  status: string;
  storedHash: string;
  tool: ActionTool;
  payload: unknown;
  decision: HitlDecision;
  requesterId: string;
  approvers: readonly {
    userId: string;
    role: string;
    stepUpVerified: boolean;
  }[];
  storedExpiresAt: number;
  now: number;
}): Promise<void> {
  const { decision, approvers } = input;
  if (
    !Object.hasOwn(BASE, input.tool) ||
    !Number.isSafeInteger(decision.expiresAt) ||
    TIERS.indexOf(decision.tier) < TIERS.indexOf(BASE[input.tool]) ||
    !TIERS.includes(decision.tier)
  )
    return fail();
  if (
    input.tenantId !== input.approvalTenantId ||
    input.status !== "approved" ||
    !input.requesterId ||
    !Number.isSafeInteger(input.now) ||
    input.now < 0 ||
    !Number.isSafeInteger(input.storedExpiresAt) ||
    input.now >= Math.min(input.storedExpiresAt, decision.expiresAt) ||
    decision.tool !== input.tool ||
    !decision.requiresApproval ||
    !approvers.length ||
    approvers.length > 10
  )
    return fail();
  if (
    (await actionPayloadHash(input.tenantId, input.tool, input.payload)) !==
    input.storedHash
  )
    return fail();
  if (approvers.some((p) => !p.userId || !["owner", "admin"].includes(p.role)))
    return fail();
  const identities = new Set(approvers.map((p) => p.userId));
  if (
    identities.size !== approvers.length ||
    ((decision.tier === "T3" || decision.requiresSecondApprover) &&
      (identities.size < 2 || identities.has(input.requesterId)))
  )
    return fail();
  if (
    (decision.tier === "T3" || decision.requiresStepUpAuth) &&
    approvers.some((p) => p.stepUpVerified !== true)
  )
    return fail();
}
