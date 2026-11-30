import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parsePolicyYaml,
  validatePolicy,
  type AgentPolicy,
} from "./policies.js";

const policy = parsePolicyYaml<AgentPolicy>(
  readFileSync(
    new URL("../../../policies/agent.yaml", import.meta.url),
    "utf8",
  ),
);
const schema: unknown = JSON.parse(
  readFileSync(
    new URL("../../../policies/schemas/agent.schema.json", import.meta.url),
    "utf8",
  ),
);
describe("agent policy", () => {
  it("validates the checked-in defaults", () => {
    expect(validatePolicy("agent", policy, schema)).toEqual([]);
  });
  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid count %s",
    (value) => {
      const doc = structuredClone(policy);
      doc.budgets.maxLlmCalls = value;
      expect(validatePolicy("agent", doc, schema).length).toBeGreaterThan(0);
    },
  );
  it("rejects unknown keys, uncertain-route drift and invalid thresholds", () => {
    expect(
      validatePolicy("agent", { ...policy, surprise: 1 }, schema).length,
    ).toBeGreaterThan(0);
    expect(
      validatePolicy(
        "agent",
        { ...policy, router: { ...policy.router, uncertainRoute: "global" } },
        schema,
      ).length,
    ).toBeGreaterThan(0);
    expect(
      validatePolicy(
        "agent",
        { ...policy, grade: { ...policy.grade, sufficientScore: 1.1 } },
        schema,
      ).length,
    ).toBeGreaterThan(0);
  });
  it("rejects budget expansion in degraded mode", () => {
    const doc = structuredClone(policy);
    doc.degradedBudgets.maxCostMicroUsd = doc.budgets.maxCostMicroUsd + 1;
    expect(validatePolicy("agent", doc, schema)).toContain(
      "agent: /degradedBudgets/maxCostMicroUsd must not exceed normal budget",
    );
  });
  it("rejects inverted grade bands and deadlines", () => {
    const doc = structuredClone(policy);
    doc.grade.ambiguousBandLow = 0.9;
    doc.synthesize.ttftTimeoutMs = doc.synthesize.timeoutMs + 1;
    expect(validatePolicy("agent", doc, schema)).toHaveLength(2);
  });
  it.each(["order", "chars", "evidence"])(
    "rejects invalid memory cross-field %s",
    (mode) => {
      const doc = structuredClone(policy);
      if (mode === "order")
        doc.conversation.recentTurns =
          doc.conversation.maxTurnsBeforeSummary + 1;
      if (mode === "chars")
        doc.conversation.summaryChars = doc.conversation.memoryChars;
      if (mode === "evidence")
        doc.conversation.maxMemoryEvidence = doc.execution.maxEvidenceChunks;
      expect(validatePolicy("agent", doc, schema).length).toBeGreaterThan(0);
    },
  );
  it("rejects retention, stream and fallback budgets outside the schema", () => {
    const doc = structuredClone(policy);
    doc.retention.days = 0;
    doc.retention.maxBatches = 101;
    doc.conversation.streamChunkChars = 0;
    doc.fallback.maxPassages = 100;
    doc.fallback.retryAfterSeconds = 0;
    expect(validatePolicy("agent", doc, schema).length).toBeGreaterThanOrEqual(
      1,
    );
  });
});
