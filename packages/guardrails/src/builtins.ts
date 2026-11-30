import type { Guard, GuardResult, Redaction } from "./index.js";

function finding(found: boolean, reason: string): GuardResult {
  return {
    verdict: found ? "flag" : "allow",
    reasons: found ? [reason] : [],
    latencyMs: 0,
  };
}

/** Cheap input check; application supplies the policy limit, never a model. */
export function inputSizeGuard(maxChars: number): Guard {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1)
    throw new Error("invalid_input_limit");
  return {
    id: "input-size-format",
    stage: "input",
    tier: 0,
    async run(ctx) {
      return finding(
        !ctx.text.trim() ||
          ctx.text.length > maxChars ||
          ctx.text.includes("\u0000"),
        "input_format_invalid",
      );
    },
  };
}

/**
 * Deterministic regex scan. Patterns come from trusted versioned policy, not
 * user/model text. Supply bounded patterns (no pathological backtracking).
 * Findings expose codes only; matched data is NEVER part of the result.
 */
export function patternGuard(options: {
  id: string;
  stage: Guard["stage"];
  patterns: readonly string[];
  redact: boolean;
}): Guard {
  const patterns = options.patterns.map(
    (pattern) => new RegExp(pattern, "giu"),
  );
  return {
    id: options.id,
    stage: options.stage,
    tier: 0,
    async run(ctx) {
      const spans: Redaction[] = [];
      for (const pattern of patterns) {
        pattern.lastIndex = 0;
        for (const match of ctx.text.matchAll(pattern)) {
          if (match[0].length > 0)
            spans.push({
              start: match.index,
              end: match.index + match[0].length,
              replacement: "[REDACTED]",
            });
        }
      }
      if (!spans.length) return finding(false, "pattern_detected");
      if (!options.redact) return finding(true, "pattern_detected");
      // A secret can match several policy patterns. Union overlaps inside this
      // detector (one coordinate system), unlike independent parallel guards.
      const merged: Redaction[] = [];
      for (const span of spans.sort((a, b) => a.start - b.start)) {
        const previous = merged.at(-1);
        if (previous && span.start <= previous.end)
          previous.end = Math.max(previous.end, span.end);
        else merged.push({ ...span });
      }
      return {
        verdict: "redact",
        reasons: ["sensitive_pattern_detected"],
        redactions: merged,
        latencyMs: 0,
      };
    },
  };
}

/** Canary generated per run by the application, never re-used across runs. */
export function canaryLeakGuard(canary: string): Guard {
  if (!canary) throw new Error("missing_canary");
  return {
    id: "output-canary-leak",
    stage: "output",
    tier: 0,
    async run(ctx) {
      const leaked = ctx.text.includes(canary);
      return {
        ...finding(leaked, "canary_leaked"),
        verdict: leaked ? "block" : "allow",
      };
    },
  };
}
