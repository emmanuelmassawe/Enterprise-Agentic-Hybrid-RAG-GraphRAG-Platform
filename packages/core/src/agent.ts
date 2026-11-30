import type {
  AgentAnswer,
  AgentStepKind,
  Citation,
  DegradedStep,
  RetrievalRoute,
} from "@platform/contracts";
import { recordDegraded } from "./degradation.js";

/** Structural match for policies/agent.yaml budgets; no config I/O in core. */
export interface AgentLimits {
  maxSteps: number;
  maxRetrievalRounds: number;
  maxLlmCalls: number;
  maxInputTokens: number;
  wallTimeMs: number;
  maxToolCalls: number;
  maxCostMicroUsd: number;
}
export interface AgentUsage {
  steps: number;
  retrievalRounds: number;
  llmCalls: number;
  inputTokens: number;
  toolCalls: number;
  costMicroUsd: number;
}
export type ReadOnlyState =
  | "route"
  | "retrieve"
  | "grade"
  | "rewrite"
  | "synthesize"
  | "verify"
  | "revise"
  | "done"
  | "abstain";
export interface AgentMachine {
  state: ReadOnlyState;
  startedAtMs: number;
  usage: AgentUsage;
  degraded: DegradedStep[];
  route: RetrievalRoute;
  revised: boolean;
  /** Evidence handed in only AFTER tenant/ACL hydration in the application. */
  evidence: Citation[];
  draft?: { answer: string; citations: Citation[]; confidence: number };
  answer?: AgentAnswer;
  stopReason?: string;
  /** Conservative reservation is consumed BEFORE any external operation. */
  pending?: { state: ReadOnlyState; estimate: StepEstimate };
}
export interface StepEstimate {
  llmCalls: number;
  inputTokens: number;
  toolCalls: number;
  costMicroUsd: number;
}
export type AgentOutcome =
  | { state: "route"; route: RetrievalRoute }
  | { state: "retrieve"; evidence: Citation[] }
  | { state: "grade"; sufficient: boolean }
  | { state: "rewrite" }
  | {
      state: "synthesize" | "revise";
      answer: string;
      citations: Citation[];
      confidence: number;
    }
  | { state: "verify"; grounded: boolean };

export function createAgent(nowMs: number): AgentMachine {
  if (!Number.isFinite(nowMs)) throw new Error("invalid_clock");
  return {
    state: "route",
    startedAtMs: nowMs,
    route: "lookup",
    revised: false,
    usage: {
      steps: 0,
      retrievalRounds: 0,
      llmCalls: 0,
      inputTokens: 0,
      toolCalls: 0,
      costMicroUsd: 0,
    },
    evidence: [],
    degraded: [],
  };
}
function terminal(machine: AgentMachine): boolean {
  return machine.state === "done" || machine.state === "abstain";
}
function abstain(machine: AgentMachine, reason: string): AgentMachine {
  return {
    ...machine,
    state: "abstain",
    pending: undefined,
    draft: undefined,
    stopReason: reason,
    answer: {
      answer: "Insufficient verified evidence to answer.",
      citations: [],
      route: machine.route,
      confidence: 0,
      abstained: true,
      degraded: machine.degraded,
    },
  };
}
/** Degradation only tightens ceilings; a mistaken larger override cannot expand them. */
export function effectiveAgentLimits(
  normal: AgentLimits,
  degraded: AgentLimits,
  isDegraded: boolean,
): AgentLimits {
  const effective = { ...normal };
  for (const key of Object.keys(normal) as (keyof AgentLimits)[]) {
    if (
      !Number.isSafeInteger(normal[key]) ||
      normal[key] < 0 ||
      !Number.isSafeInteger(degraded[key]) ||
      degraded[key] < 0
    )
      throw new Error("invalid_agent_limits");
    effective[key] = isDegraded
      ? Math.min(normal[key], degraded[key])
      : normal[key];
  }
  return effective;
}
function expired(
  machine: AgentMachine,
  limits: AgentLimits,
  nowMs: number,
): boolean {
  return (
    !Number.isFinite(nowMs) ||
    nowMs < machine.startedAtMs ||
    nowMs - machine.startedAtMs >= limits.wallTimeMs
  );
}

function budgetFailure(
  usage: AgentUsage,
  limits: AgentLimits,
): string | undefined {
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error("invalid_agent_limits");
  }
  const checks: [keyof AgentUsage, number][] = [
    ["steps", limits.maxSteps],
    ["retrievalRounds", limits.maxRetrievalRounds],
    ["llmCalls", limits.maxLlmCalls],
    ["inputTokens", limits.maxInputTokens],
    ["toolCalls", limits.maxToolCalls],
    ["costMicroUsd", limits.maxCostMicroUsd],
  ];
  for (const [key, ceiling] of checks) {
    if (!Number.isSafeInteger(usage[key]) || usage[key] > ceiling)
      return `budget_${key}`;
  }
  return undefined;
}

/**
 * Reserve upper bounds BEFORE making a call. A denied reservation performs no
 * work. Counts remain conservative (unused reservations are not refunded).
 * Adapters must enforce token/output caps and a deadline ≤ remaining wall time;
 * core cannot cancel I/O. Pass paid retries through new reservations too.
 */
export function beginAgentStep(
  machine: AgentMachine,
  estimate: StepEstimate,
  limits: AgentLimits,
  nowMs: number,
): AgentMachine {
  if (terminal(machine)) return machine;
  if (machine.pending) throw new Error("agent_step_already_pending");
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error("invalid_agent_limits");
  }
  if (Object.values(estimate).some((v) => !Number.isSafeInteger(v) || v < 0))
    throw new Error("invalid_step_estimate");
  if (expired(machine, limits, nowMs)) return abstain(machine, "wall_time");
  const usage: AgentUsage = {
    steps: machine.usage.steps + 1,
    retrievalRounds:
      machine.usage.retrievalRounds + (machine.state === "retrieve" ? 1 : 0),
    llmCalls: machine.usage.llmCalls + estimate.llmCalls,
    inputTokens: machine.usage.inputTokens + estimate.inputTokens,
    toolCalls: machine.usage.toolCalls + estimate.toolCalls,
    costMicroUsd: machine.usage.costMicroUsd + estimate.costMicroUsd,
  };
  const failure = budgetFailure(usage, limits);
  if (failure) return abstain(machine, failure);
  if (
    machine.degraded.includes("retrieval_only") &&
    machine.state !== "route" &&
    machine.state !== "retrieve"
  )
    return abstain(machine, "retrieval_only");
  return {
    ...machine,
    usage,
    pending: { state: machine.state, estimate: { ...estimate } },
  };
}

/** Reserve a paid operation, including preflight guards or a nested query
 * embedding. This consumes resources, not another state-machine step. Retry
 * attempts must reserve independently. Terminal runs cannot buy more work.
 */
export function reserveAgentCall(
  machine: AgentMachine,
  estimate: StepEstimate,
  limits: AgentLimits,
  nowMs: number,
): AgentMachine {
  if (terminal(machine)) return machine;
  if (
    Object.values(estimate).some(
      (value) => !Number.isSafeInteger(value) || value < 0,
    )
  )
    throw new Error("invalid_step_estimate");
  if (expired(machine, limits, nowMs)) return abstain(machine, "wall_time");
  const usage = {
    ...machine.usage,
    llmCalls: machine.usage.llmCalls + estimate.llmCalls,
    inputTokens: machine.usage.inputTokens + estimate.inputTokens,
    toolCalls: machine.usage.toolCalls + estimate.toolCalls,
    costMicroUsd: machine.usage.costMicroUsd + estimate.costMicroUsd,
  };
  const failure = budgetFailure(usage, limits);
  return failure ? abstain(machine, failure) : { ...machine, usage };
}

function sameCitation(a: Citation, b: Citation): boolean {
  return (
    a.chunkId === b.chunkId &&
    a.documentId === b.documentId &&
    a.page === b.page
  );
}
/** Identity includes document AND page, not just a chunk UUID supplied by a model. */
export function citationsAuthorized(
  citations: readonly Citation[],
  evidence: readonly Citation[],
): boolean {
  return (
    citations.length > 0 &&
    citations.every((c) => evidence.some((e) => sameCitation(c, e)))
  );
}

/** Strict transition reducer. It never calls models, tools, storage or a clock. */
export function finishAgentStep(
  machine: AgentMachine,
  outcome: AgentOutcome,
  limits: AgentLimits,
  nowMs: number,
  options: { reviseOnce: boolean; minConfidence: number },
): AgentMachine {
  if (terminal(machine)) return machine;
  if (
    !machine.pending ||
    machine.pending.state !== outcome.state ||
    machine.state !== outcome.state
  )
    throw new Error("invalid_agent_transition");
  if (expired(machine, limits, nowMs)) return abstain(machine, "wall_time");
  const failure = budgetFailure(machine.usage, limits);
  if (failure) return abstain(machine, failure);
  if (
    machine.degraded.includes("retrieval_only") &&
    outcome.state !== "route" &&
    outcome.state !== "retrieve"
  )
    return abstain(machine, "retrieval_only");
  const next: AgentMachine = { ...machine, pending: undefined };
  switch (outcome.state) {
    case "route":
      return { ...next, route: outcome.route, state: "retrieve" };
    case "retrieve": {
      if (outcome.evidence.length === 0) return abstain(next, "no_evidence");
      return {
        ...next,
        evidence: outcome.evidence.map((c) => ({ ...c })),
        state: "grade",
      };
    }
    case "grade":
      if (outcome.sufficient) return { ...next, state: "synthesize" };
      return next.usage.retrievalRounds >= limits.maxRetrievalRounds
        ? abstain(next, "insufficient_evidence")
        : { ...next, state: "rewrite" };
    case "rewrite":
      return { ...next, state: "retrieve", evidence: [], draft: undefined };
    case "synthesize":
    case "revise": {
      if (
        !Number.isFinite(outcome.confidence) ||
        outcome.confidence < options.minConfidence ||
        outcome.confidence > 1 ||
        !outcome.answer.trim()
      )
        return abstain(next, "low_confidence");
      return {
        ...next,
        state: "verify",
        revised: next.revised || outcome.state === "revise",
        draft: {
          answer: outcome.answer,
          citations: outcome.citations.map((c) => ({ ...c })),
          confidence: outcome.confidence,
        },
      };
    }
    case "verify": {
      const draft = next.draft;
      // Authorization/citation checking is NEVER skipped, even when the
      // degradation ladder permits skipping the expensive groundedness judge.
      const supported =
        draft &&
        citationsAuthorized(draft.citations, next.evidence) &&
        outcome.grounded;
      if (!supported)
        return options.reviseOnce && !next.revised
          ? { ...next, state: "revise" }
          : abstain(next, "unsupported_answer");
      return {
        ...next,
        state: "done",
        draft: undefined,
        answer: {
          ...draft,
          route: next.route,
          abstained: false,
          degraded: next.degraded,
        },
      };
    }
  }
}

/** Failures never publish a partial/unverified draft. */
export function failAgentStep(machine: AgentMachine): AgentMachine {
  return terminal(machine) ? machine : abstain(machine, "step_failed");
}
export function degradeAgent(
  machine: AgentMachine,
  step: DegradedStep,
): AgentMachine {
  if (terminal(machine)) return machine;
  return { ...machine, degraded: recordDegraded(machine.degraded, step) };
}

/** Map full machine states onto the already-migrated trace table CHECK. */
export function agentStepKind(
  state: Exclude<ReadOnlyState, "done" | "abstain">,
): AgentStepKind {
  return state === "rewrite"
    ? "grade"
    : state === "revise"
      ? "synthesize"
      : state;
}
