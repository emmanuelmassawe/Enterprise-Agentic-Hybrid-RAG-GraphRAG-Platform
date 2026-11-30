/** Guard execution only; vendor classifiers, event storage and clock are ports. */
export * from "./builtins.js";
export type Verdict = "allow" | "flag" | "redact" | "block" | "escalate";
export type GuardStage = "input" | "ingest" | "retrieval" | "output" | "tool";
export interface Redaction {
  start: number;
  end: number;
  replacement: string;
}
export interface GuardResult {
  verdict: Verdict;
  score?: number;
  /** Codes only — no prompt, excerpt, PII, secret or exception text. */
  reasons: string[];
  redactions?: Redaction[];
  latencyMs: number;
}
export interface GuardContext {
  text: string;
  /** Trusted, caller-supplied metadata; never merged from model output. */
  metadata: Readonly<Record<string, unknown>>;
}
export interface Guard {
  id: string;
  stage: GuardStage;
  tier: 0 | 1 | 2;
  run(ctx: Readonly<GuardContext>): Promise<GuardResult>;
}
export interface GuardPolicy {
  id: string;
  stage: GuardStage;
  tier: 0 | 1 | 2;
  action: Verdict;
  failOpen: boolean;
}
export interface GuardEvent {
  guardId: string;
  stage: GuardStage;
  tier: 0 | 1 | 2;
  verdict: Verdict;
  score?: number;
  reasons: string[];
  latencyMs: number;
}
const PRIORITY: Record<Verdict, number> = {
  allow: 0,
  flag: 1,
  redact: 2,
  escalate: 3,
  block: 4,
};
export function mergeVerdicts(verdicts: readonly Verdict[]): Verdict {
  return verdicts.reduce(
    (a, b) => (PRIORITY[a] >= PRIORITY[b] ? a : b),
    "allow",
  );
}

/** Overlapping spans are unsafe to compose: fail closed instead of guessing. */
export function redactText(
  text: string,
  redactions: readonly Redaction[],
): string {
  let end = 0;
  let output = "";
  for (const span of [...redactions].sort((a, b) => a.start - b.start)) {
    if (
      !Number.isSafeInteger(span.start) ||
      !Number.isSafeInteger(span.end) ||
      span.start < end ||
      span.start < 0 ||
      span.end <= span.start ||
      span.end > text.length ||
      typeof span.replacement !== "string"
    ) {
      throw new Error("invalid_redaction");
    }
    output += text.slice(end, span.start) + span.replacement;
    end = span.end;
  }
  return output + text.slice(end);
}

export interface GuardBatch {
  verdict: Verdict;
  /** Empty on block/escalate: an unapproved candidate must not escape. */
  text: string;
  events: GuardEvent[];
  skipped: string[];
}

/**
 * Tier-0 is sequential (later guards see redacted text), then eligible Tier-1/2
 * run in parallel against the same snapshot. The caller selects expensive
 * guards using risk/sampling policy and must bound model latency in adapters.
 * Every result is recorded before returning; sink failure rejects the run.
 * Missing selected implementations and malformed output ALWAYS fail closed.
 */
export async function runGuards(options: {
  stage: GuardStage;
  context: GuardContext;
  policies: readonly GuardPolicy[];
  guards: readonly Guard[];
  selectedExpensiveIds: ReadonlySet<string>;
  /** Evaluate risk after Tier-0 findings, without re-running cheap guards. */
  selectExpensive?: (events: readonly GuardEvent[]) => ReadonlySet<string>;
  now: () => number;
  record: (event: GuardEvent) => Promise<void>;
  /** Whole Tier-0 batch wall time; avoids summing independently rounded guards. */
  recordTier0Timing?: (latencyMs: number) => void;
}): Promise<GuardBatch> {
  const { stage, now, record } = options;
  if (
    new Set(options.policies.map((p) => p.id)).size !==
      options.policies.length ||
    new Set(options.guards.map((g) => g.id)).size !== options.guards.length
  ) {
    throw new Error("duplicate_guard_id");
  }
  const implementations = new Map(options.guards.map((g) => [g.id, g]));
  const policies = options.policies.filter((p) => p.stage === stage);
  const events: GuardEvent[] = [];
  const skipped: string[] = [];
  let text = options.context.text;

  async function execute(
    policy: GuardPolicy,
    input: string,
  ): Promise<{ event: GuardEvent; redactions: Redaction[] }> {
    const start = now();
    let result: GuardResult;
    let failed = false;
    const guard = implementations.get(policy.id);
    if (!guard || guard.stage !== stage || guard.tier !== policy.tier) {
      result = {
        verdict: "block",
        reasons: ["guard_unavailable"],
        latencyMs: 0,
      };
    } else {
      try {
        result = await guard.run(
          Object.freeze({ text: input, metadata: options.context.metadata }),
        );
      } catch {
        failed = true;
        result = {
          verdict: policy.failOpen
            ? "flag"
            : policy.action === "escalate"
              ? "escalate"
              : "block",
          reasons: [
            policy.failOpen
              ? "guard_error_fail_open"
              : "guard_error_fail_closed",
          ],
          latencyMs: 0,
        };
      }
    }
    // Recompute timings; do not trust a model/adapter's claimed latency.
    let invalid = !result || typeof result !== "object";
    if (!invalid) {
      invalid =
        !Object.hasOwn(PRIORITY, result.verdict) ||
        !Array.isArray(result.reasons) ||
        result.reasons.some(
          (r) => typeof r !== "string" || !/^[a-z0-9_.:-]{1,64}$/i.test(r),
        ) ||
        (result.score !== undefined && !Number.isFinite(result.score));
      try {
        redactText(input, result.redactions ?? []);
      } catch {
        invalid = true;
      }
      if (result.verdict === "redact" && !result.redactions?.length)
        invalid = true;
    }
    if (invalid)
      result = {
        verdict: "block",
        reasons: ["invalid_guard_result"],
        latencyMs: 0,
      };
    // Errors have explicit semantics above; a normal finding applies the policy
    // action but cannot weaken a stronger verdict returned by the guard.
    let verdict =
      result.verdict === "allow" || failed
        ? result.verdict
        : mergeVerdicts([result.verdict, policy.action]);
    if (verdict === "redact" && !result.redactions?.length) verdict = "block";
    const event: GuardEvent = {
      guardId: policy.id,
      stage,
      tier: policy.tier,
      verdict,
      reasons: result.reasons,
      latencyMs: Math.max(0, Math.round(now() - start)),
      ...(result.score === undefined ? {} : { score: result.score }),
    };
    return { event, redactions: result.redactions ?? [] };
  }
  const tier0Started = now();
  const tier0Timing = () =>
    options.recordTier0Timing?.(Math.max(0, now() - tier0Started));
  for (const policy of policies.filter((p) => p.tier === 0)) {
    const result = await execute(policy, text);
    events.push(result.event);
    await record(result.event);
    if (result.event.verdict === "redact")
      text = redactText(text, result.redactions);
    if (result.event.verdict === "block") {
      tier0Timing();
      return {
        verdict: result.event.verdict,
        text: "",
        events,
        skipped: policies
          .filter((p) => !events.some((e) => e.guardId === p.id))
          .map((p) => p.id),
      };
    }
  }
  tier0Timing();
  const expensive = policies.filter((p) => p.tier > 0);
  const selectedIds =
    options.selectExpensive?.(events) ?? options.selectedExpensiveIds;
  const selected = expensive.filter((p) => selectedIds.has(p.id));
  skipped.push(
    ...expensive.filter((p) => !selectedIds.has(p.id)).map((p) => p.id),
  );
  const results = await Promise.all(selected.map((p) => execute(p, text)));
  const spans: Redaction[] = [];
  for (const result of results) {
    events.push(result.event);
    await record(result.event);
    if (result.event.verdict === "redact") spans.push(...result.redactions);
  }
  let verdict = mergeVerdicts(events.map((e) => e.verdict));
  try {
    text = redactText(text, spans);
  } catch {
    // Conflicting independent redactions cannot be applied safely.
    const event: GuardEvent = {
      guardId: "redaction-merge",
      stage,
      tier: 0,
      verdict: "block",
      reasons: ["conflicting_redactions"],
      latencyMs: 0,
    };
    events.push(event);
    await record(event);
    verdict = "block";
  }
  return {
    verdict,
    text: verdict === "block" || verdict === "escalate" ? "" : text,
    events,
    skipped,
  };
}
