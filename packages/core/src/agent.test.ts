import { describe, expect, it } from "vitest";
import type { Citation } from "@platform/contracts";
import {
  agentStepKind,
  reserveAgentCall,
  beginAgentStep,
  citationsAuthorized,
  createAgent,
  degradeAgent,
  effectiveAgentLimits,
  failAgentStep,
  finishAgentStep,
  type AgentLimits,
  type AgentMachine,
  type AgentOutcome,
} from "./agent.js";

const limits: AgentLimits = {
  maxSteps: 6,
  maxRetrievalRounds: 3,
  maxLlmCalls: 8,
  maxInputTokens: 60000,
  wallTimeMs: 60000,
  maxToolCalls: 6,
  maxCostMicroUsd: 25000,
};
const estimate = {
  llmCalls: 1,
  inputTokens: 100,
  toolCalls: 0,
  costMicroUsd: 50,
};
const options = { reviseOnce: true, minConfidence: 0.35 };
const citation: Citation = {
  chunkId: "11111111-1111-4111-8111-111111111111",
  documentId: "22222222-2222-4222-8222-222222222222",
  page: 1,
};
function step(
  machine: AgentMachine,
  outcome: AgentOutcome,
  budget = limits,
): AgentMachine {
  return finishAgentStep(
    beginAgentStep(machine, estimate, budget, 1),
    outcome,
    budget,
    2,
    options,
  );
}
function draft(budget = limits): AgentMachine {
  let m = step(createAgent(0), { state: "route", route: "lookup" }, budget);
  m = step(m, { state: "retrieve", evidence: [citation] }, budget);
  m = step(m, { state: "grade", sufficient: true }, budget);
  return step(
    m,
    {
      state: "synthesize",
      answer: "Supported fact [doc:1]",
      citations: [citation],
      confidence: 0.8,
    },
    budget,
  );
}

describe("read-only agent reducer", () => {
  it("reserves nested paid attempts without buying extra state transitions", () => {
    const preflight = reserveAgentCall(createAgent(0), estimate, limits, 0);
    expect(preflight.usage.steps).toBe(0);
    const pending = beginAgentStep(preflight, estimate, limits, 0);
    const nested = reserveAgentCall(pending, estimate, limits, 1);
    expect(nested.usage).toMatchObject({
      steps: 1,
      llmCalls: 3,
      inputTokens: 300,
      costMicroUsd: 150,
    });
    expect(nested.pending).toEqual(pending.pending);
    const denied = reserveAgentCall(
      nested,
      estimate,
      { ...limits, maxLlmCalls: 3 },
      2,
    );
    expect(denied.stopReason).toBe("budget_llmCalls");
    expect(denied.usage).toEqual(nested.usage);
    expect(reserveAgentCall(denied, estimate, limits, 2)).toBe(denied);
    expect(() =>
      reserveAgentCall(
        createAgent(0),
        { ...estimate, inputTokens: NaN },
        limits,
        0,
      ),
    ).toThrow("invalid_step_estimate");
    expect(
      reserveAgentCall(createAgent(0), estimate, limits, 60000).stopReason,
    ).toBe("wall_time");
  });

  it("publishes only after VERIFY, with authorized citations", () => {
    const m = draft();
    expect(m.answer).toBeUndefined();
    const done = step(m, { state: "verify", grounded: true });
    expect(done.state).toBe("done");
    expect(done.answer).toMatchObject({
      abstained: false,
      citations: [citation],
      confidence: 0.8,
    });
    expect(done.usage.steps).toBe(5);
    expect(beginAgentStep(done, estimate, limits, 999999)).toBe(done);
  });
  it("cannot jump states, complete without reservation, or overlap operations", () => {
    expect(() =>
      finishAgentStep(
        createAgent(0),
        { state: "verify", grounded: true },
        limits,
        1,
        options,
      ),
    ).toThrow("invalid_agent_transition");
    const reserved = beginAgentStep(createAgent(0), estimate, limits, 0);
    expect(() => beginAgentStep(reserved, estimate, limits, 0)).toThrow(
      "already_pending",
    );
    expect(() =>
      finishAgentStep(reserved, { state: "rewrite" }, limits, 1, options),
    ).toThrow("invalid_agent_transition");
  });
  it("abstains for empty evidence, and rewrites insufficient evidence within round budget", () => {
    const retrieve = step(createAgent(0), {
      state: "route",
      route: "relational",
    });
    expect(step(retrieve, { state: "retrieve", evidence: [] }).stopReason).toBe(
      "no_evidence",
    );
    const grade = step(retrieve, { state: "retrieve", evidence: [citation] });
    const rewrite = step(grade, { state: "grade", sufficient: false });
    expect(rewrite.state).toBe("rewrite");
    expect(step(rewrite, { state: "rewrite" }).state).toBe("retrieve");
    const oneRound = { ...limits, maxRetrievalRounds: 1 };
    expect(
      step(grade, { state: "grade", sufficient: false }, oneRound).stopReason,
    ).toBe("insufficient_evidence");
  });
  it("checks the entire citation identity, not just the chunk", () => {
    expect(citationsAuthorized([], [citation])).toBe(false);
    expect(
      citationsAuthorized([{ ...citation, documentId: "forged" }], [citation]),
    ).toBe(false);
    expect(citationsAuthorized([{ ...citation, page: 7 }], [citation])).toBe(
      false,
    );
    const m = draft();
    const forged = {
      ...m,
      draft: { ...m.draft!, citations: [{ ...citation, page: 7 }] },
    };
    expect(step(forged, { state: "verify", grounded: true }).state).toBe(
      "revise",
    );
  });
  it("revises at most once, then abstains without publishing the draft", () => {
    const large = { ...limits, maxSteps: 10 };
    const revise = step(
      draft(large),
      { state: "verify", grounded: false },
      large,
    );
    expect(revise.state).toBe("revise");
    const verified = step(
      revise,
      {
        state: "revise",
        answer: "New draft",
        citations: [citation],
        confidence: 0.9,
      },
      large,
    );
    const result = step(verified, { state: "verify", grounded: false }, large);
    expect(result.state).toBe("abstain");
    expect(result.draft).toBeUndefined();
    expect(result.answer).toMatchObject({
      abstained: true,
      citations: [],
      confidence: 0,
    });
  });
  it("default six-step cap refuses the seventh step, even to finish revision", () => {
    const revise = step(draft(), { state: "verify", grounded: false });
    const verify = step(revise, {
      state: "revise",
      answer: "Revision",
      citations: [citation],
      confidence: 0.9,
    });
    expect(beginAgentStep(verify, estimate, limits, 3).stopReason).toBe(
      "budget_steps",
    );
  });
  it.each([NaN, Infinity, -0.1, 0.2, 1.1])(
    "rejects invalid/low confidence %s",
    (confidence) => {
      const m = draft();
      const synth = { ...m, state: "synthesize" as const, pending: undefined };
      expect(
        step(synth, {
          state: "synthesize",
          answer: "Candidate",
          citations: [citation],
          confidence,
        }).stopReason,
      ).toBe("low_confidence");
    },
  );
  it.each([
    ["maxSteps", 0, "steps"],
    ["maxRetrievalRounds", 0, "retrievalRounds"],
    ["maxLlmCalls", 0, "llmCalls"],
    ["maxInputTokens", 99, "inputTokens"],
    ["maxToolCalls", 0, "toolCalls"],
    ["maxCostMicroUsd", 49, "costMicroUsd"],
  ] as const)(
    "preflights %s without consuming anything",
    (key, cap, reason) => {
      const m = { ...createAgent(0), state: "retrieve" as const };
      const result = beginAgentStep(
        m,
        { ...estimate, toolCalls: 1 },
        { ...limits, [key]: cap },
        1,
      );
      expect(result.stopReason).toBe(`budget_${reason}`);
      expect(result.usage).toEqual(m.usage);
      expect(result.pending).toBeUndefined();
    },
  );
  it("permits exactly the ceiling, but not a late completion or invalid estimate", () => {
    const m = beginAgentStep(
      createAgent(0),
      { ...estimate, costMicroUsd: 25000 },
      limits,
      59999,
    );
    expect(m.pending).toBeDefined();
    expect(
      finishAgentStep(
        m,
        { state: "route", route: "lookup" },
        limits,
        60000,
        options,
      ).stopReason,
    ).toBe("wall_time");
    expect(
      beginAgentStep(createAgent(0), estimate, limits, -1).stopReason,
    ).toBe("wall_time");
    for (const cost of [-1, 0.5, NaN, Infinity])
      expect(() =>
        beginAgentStep(
          createAgent(0),
          { ...estimate, costMicroUsd: cost },
          limits,
          1,
        ),
      ).toThrow("invalid_step_estimate");
  });
  it("rechecks tightened budgets and retrieval-only degradation at completion", () => {
    const reserved = beginAgentStep(draft(), estimate, limits, 2);
    expect(
      finishAgentStep(
        reserved,
        { state: "verify", grounded: true },
        { ...limits, maxSteps: 4 },
        3,
        options,
      ).stopReason,
    ).toBe("budget_steps");
    expect(
      finishAgentStep(
        degradeAgent(reserved, "retrieval_only"),
        { state: "verify", grounded: true },
        limits,
        3,
        options,
      ).stopReason,
    ).toBe("retrieval_only");
  });
  it("degrades idempotently, never expands budgets and never skips citation checks", () => {
    let m = degradeAgent(degradeAgent(draft(), "rerank"), "rerank");
    expect(m.degraded).toEqual(["rerank"]);
    expect(
      effectiveAgentLimits(
        limits,
        { ...limits, maxSteps: 99, maxLlmCalls: 2 },
        true,
      ),
    ).toMatchObject({ maxSteps: 6, maxLlmCalls: 2 });
    m = degradeAgent(m, "grade_verify");
    expect(step(m, { state: "verify", grounded: false }).state).not.toBe(
      "done",
    );
    expect(
      beginAgentStep(
        degradeAgent(draft(), "retrieval_only"),
        estimate,
        limits,
        1,
      ).stopReason,
    ).toBe("retrieval_only");
    expect(agentStepKind("rewrite")).toBe("grade");
    expect(agentStepKind("revise")).toBe("synthesize");
    expect(failAgentStep(m).answer?.abstained).toBe(true);
  });
});
