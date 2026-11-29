/**
 * Degradation ladder (agent.md §15.3).
 *
 * Applied **in order** when a stage times out or the request budget is
 * exhausted. Every step is recorded (agent_runs.degraded[], SSE `degraded`
 * event) — silent degradation is forbidden (§13.2).
 *
 *   1 drop graph → 2 skip rerank → 3 skip grade/verify → 4 reduce top_k
 *   → 5 retrieval-only → 6 503 + Retry-After
 */

import { DEGRADED_STEPS, type DegradedStep } from "@platform/contracts";

/** Ordered ladder steps that a request can take before giving up. */
export const DEGRADATION_LADDER: readonly DegradedStep[] = [
  "graph",
  "rerank",
  "grade_verify",
  "reduced_context",
  "retrieval_only",
];

export type DegradationAction =
  | { kind: "step"; step: DegradedStep }
  | { kind: "reject"; retryAfterMs: number };

/** Next rung to take given what has already been degraded. */
export function nextDegradation(
  alreadyDegraded: readonly DegradedStep[],
  opts: { retryAfterMs?: number } = {},
): DegradationAction {
  const taken = new Set(alreadyDegraded);
  for (const step of DEGRADATION_LADDER) {
    if (!taken.has(step)) return { kind: "step", step };
  }
  return { kind: "reject", retryAfterMs: opts.retryAfterMs ?? 5_000 };
}

/** Append a step once, preserving ladder order (used by retrieval + agent). */
export function recordDegraded(
  current: readonly DegradedStep[],
  step: DegradedStep,
): DegradedStep[] {
  if (current.includes(step)) return [...current];
  const next = [...current, step];
  return DEGRADED_STEPS.filter((s) => next.includes(s));
}
