import { z } from "zod";
import { CitationSchema } from "@platform/contracts";
import { citationsAuthorized } from "@platform/core";
import { inputSizeGuard, patternGuard, type Guard } from "@platform/guardrails";
import type { ApiPolicies } from "../../deps.js";
import { inlineCitationsMatch } from "./run.js";
import type { ReadOnlyAgentDeps } from "./types.js";

/** Ingestion's regexes use Python inline case-insensitive flags. The JS engine
 * gets equivalent flags from patternGuard; reject unsupported inline modifiers
 * rather than silently changing the scan semantics.
 */
export function javascriptScanPatterns(patterns: readonly string[]): string[] {
  return patterns.map((pattern) => {
    const source = pattern.startsWith("(?i)") ? pattern.slice(4) : pattern;
    // Other (?...) forms may be lookarounds/noncapturing groups and are valid JS;
    // RegExp construction in patternGuard validates the remaining syntax.
    // Python permits \" as an identity escape; Unicode-mode JavaScript does not.
    return source.replace(/\\"/g, '"');
  });
}

export function createAgentSafety(
  policies: ApiPolicies,
  sample: number,
): ReadOnlyAgentDeps["safety"] {
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1)
    throw new Error("invalid_guard_sample");
  const scan = policies.ingestion.scan;
  const injection = javascriptScanPatterns(scan.injectionPatterns);
  const sensitive = javascriptScanPatterns([
    ...scan.secretPatterns,
    ...scan.piiPatterns,
  ]);
  const citationGuard: Guard = {
    id: "output-citation-validator",
    stage: "output",
    tier: 0,
    async run(ctx) {
      const citations = z
        .array(CitationSchema)
        .safeParse(ctx.metadata.citations);
      const evidence = z.array(CitationSchema).safeParse(ctx.metadata.evidence);
      const valid =
        citations.success &&
        evidence.success &&
        citationsAuthorized(citations.data, evidence.data) &&
        inlineCitationsMatch(ctx.text, citations.data);
      return {
        verdict: valid ? "allow" : "block",
        reasons: valid ? [] : ["unauthorized_citation"],
        latencyMs: 0,
      };
    },
  };
  const pii = patternGuard({
    id: "output-pii-leak-scan",
    stage: "output",
    patterns: sensitive,
    redact: true,
  });
  const outputPii: Guard = {
    ...pii,
    async run(ctx) {
      // Authorized citation UUIDs are identifiers, not card/phone numbers.
      // Mask only the exact canonical marker grammar, retaining span offsets.
      const text = ctx.text.replace(
        /\[[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d+\]/gi,
        (match) => " ".repeat(match.length),
      );
      return pii.run({ ...ctx, text });
    },
  };
  return {
    policies: policies.guardrails.guards,
    guards: [
      inputSizeGuard(policies.agent.execution.maxQueryChars),
      patternGuard({
        id: "input-injection-heuristics",
        stage: "input",
        patterns: injection,
        redact: false,
      }),
      patternGuard({
        id: "input-pii-secrets",
        stage: "input",
        patterns: sensitive,
        redact: true,
      }),
      patternGuard({
        id: "retrieval-quarantine",
        stage: "retrieval",
        patterns: injection,
        redact: false,
      }),
      {
        id: "tool-policy-check",
        stage: "tool",
        tier: 0,
        async run(ctx) {
          return {
            verdict: ctx.metadata.toolAuthorized === true ? "allow" : "block",
            reasons:
              ctx.metadata.toolAuthorized === true
                ? []
                : ["tool_not_authorized"],
            latencyMs: 0,
          };
        },
      },
      citationGuard,
      outputPii,
      {
        id: "output-exfiltration",
        stage: "output",
        tier: 0,
        async run(ctx) {
          // Conservative v1: no outbound hosts are approved. Reject active
          // HTML/images/URLs instead of rewriting and claiming re-grounding.
          const unsafe = /(?:https?:|javascript:|data:|!\[|<\/?[a-z])/i.test(
            ctx.text,
          );
          return {
            verdict: unsafe ? "block" : "allow",
            reasons: unsafe ? ["outbound_content_rejected"] : [],
            latencyMs: 0,
          };
        },
      },
      // output-canary-leak is constructed per run by the orchestrator. Tier-1/2
      // guards are also constructed there to enforce paid-call reservations.
    ],
    selectedExpensiveIds(stage, flagged) {
      const selected =
        flagged || sample < policies.guardrails.tier1InvocationRateMax;
      return new Set(
        selected
          ? policies.guardrails.guards
              .filter((g) => g.stage === stage && g.tier > 0)
              .map((g) => g.id)
          : [],
      );
    },
  };
}
