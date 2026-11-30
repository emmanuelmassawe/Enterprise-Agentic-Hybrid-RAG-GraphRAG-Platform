import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  parsePolicyYaml,
  validatePolicy,
  type RetrievalPolicy,
} from "./policies.js";
const policy = parsePolicyYaml<RetrievalPolicy>(
  readFileSync(
    new URL("../../../policies/retrieval.yaml", import.meta.url),
    "utf8",
  ),
);
const schema: unknown = JSON.parse(
  readFileSync(
    new URL("../../../policies/schemas/retrieval.schema.json", import.meta.url),
    "utf8",
  ),
);
describe("ANN candidate policy", () => {
  it("validates the default bounded multiplier", () => {
    expect(policy.annCandidateMultiplier).toBe(4);
    expect(validatePolicy("retrieval", policy, schema)).toEqual([]);
  });
  it.each([0, -1, 1.5, 9, "4", null])(
    "rejects invalid multiplier %s",
    (value) => {
      expect(
        validatePolicy(
          "retrieval",
          { ...policy, annCandidateMultiplier: value },
          schema,
        ).length,
      ).toBeGreaterThan(0);
    },
  );
  it("requires an explicit multiplier", () => {
    const { annCandidateMultiplier: _, ...rest } = policy;
    expect(validatePolicy("retrieval", rest, schema).length).toBeGreaterThan(0);
  });
});
