import { describe, expect, it, vi } from "vitest";
import { orderAfterRerank, shouldAbstain } from "@platform/core";
import type { LlmProvider, LlmResult, RerankCandidate, Reranker } from "../ports/index.js";
import {
  DEFAULT_RERANK_MODEL,
  GeminiListwiseReranker,
  LISTWISE_MAX_CANDIDATES,
  NoopReranker,
  WorkersAiBgeReranker,
  WORKERS_AI_PROVIDER,
  createReranker,
  parseIndexOrder,
  type AiRun,
} from "./reranker.js";

/**
 * §8.4 reranker adapters. The property that matters most here is the one §3.4
 * warns about: BGE "results reference contexts by index", so mapping a response
 * entry back to a chunk id is POSITIONAL. An off-by-one would not throw — it
 * would silently attribute one passage's relevance to another and reorder a
 * user's search results.
 */

const CANDIDATES: RerankCandidate[] = [
  { id: "chunk-a", text: "alpha text about notice periods" },
  { id: "chunk-b", text: "beta text about termination" },
  { id: "chunk-c", text: "gamma text about severance" },
];

function llmResult(text: string, overrides: Partial<LlmResult> = {}): LlmResult {
  return {
    text,
    provider: "gemini",
    model: "gemini-3.1-flash-lite",
    inputTokens: 120,
    outputTokens: 12,
    cached: false,
    finishReason: "STOP",
    ...overrides,
  };
}

describe("WorkersAiBgeReranker — positional index mapping (§3.4)", () => {
  it("sends the documented input shape", async () => {
    const run = vi.fn<AiRun>(async () => ({ response: [] }));
    const reranker = new WorkersAiBgeReranker(run, DEFAULT_RERANK_MODEL);
    await reranker.rerank({ query: "notice period", candidates: CANDIDATES, topK: 8, timeoutMs: 300 });

    expect(run).toHaveBeenCalledTimes(1);
    const [model, inputs] = run.mock.calls[0]!;
    expect(model).toBe("@cf/baai/bge-reranker-base");
    expect(inputs).toEqual({
      query: "notice period",
      contexts: [{ text: CANDIDATES[0]!.text }, { text: CANDIDATES[1]!.text }, { text: CANDIDATES[2]!.text }],
      top_k: 3, // clamped to the candidate count, not the requested 8
    });
  });

  it("maps response indices to the RIGHT candidate ids, in the model's order", async () => {
    // The model returns them out of order and refers to contexts by index.
    const run: AiRun = async () => ({
      response: [
        { id: 2, score: 4.0 },
        { id: 0, score: -1.0 },
        { id: 1, score: 0.0 },
      ],
    });
    const { scores } = await new WorkersAiBgeReranker(run, "m").rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    expect(scores.map((s) => s.id)).toEqual(["chunk-c", "chunk-a", "chunk-b"]);
  });

  it("maps logits through sigmoid onto the single [0,1] scale τ_min uses", async () => {
    const run: AiRun = async () => ({ response: [{ id: 0, score: 0 }] });
    const { scores } = await new WorkersAiBgeReranker(run, "m").rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 1,
      timeoutMs: 300,
    });
    // sigmoid(0) = 0.5 exactly; a raw logit of 0 leaking through would read as
    // "no relevance" and trip early abstention on a perfectly good match.
    expect(scores[0]?.score).toBe(0.5);
  });

  it("skips an out-of-range or non-integral index instead of misattributing it", async () => {
    const run: AiRun = async () => ({
      response: [
        { id: 99, score: 5 }, // beyond the candidate list
        { id: -1, score: 5 }, // negative
        { id: 1.5, score: 5 }, // not an index at all
        { id: 1, score: 2 }, // the only usable entry
      ],
    });
    const { scores } = await new WorkersAiBgeReranker(run, "m").rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 4,
      timeoutMs: 300,
    });
    expect(scores).toHaveLength(1);
    expect(scores[0]?.id).toBe("chunk-b");
  });

  it("skips an entry with no index rather than assuming 0", async () => {
    // The binding's own type marks `id` optional. Defaulting it to 0 would hand
    // the top score to whichever chunk happened to be first.
    const run: AiRun = async () => ({ response: [{ score: 9 }] });
    const { scores } = await new WorkersAiBgeReranker(run, "m").rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    expect(scores).toEqual([]);
  });

  it("skips a non-finite score so NaN cannot poison RRF fusion", async () => {
    const run: AiRun = async () => ({
      response: [
        { id: 0, score: Number.NaN },
        { id: 1 },
        { id: 2, score: "3" },
      ],
    });
    const { scores } = await new WorkersAiBgeReranker(run, "m").rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    expect(scores).toEqual([]);
  });

  it("keeps the first of a duplicated index", async () => {
    const run: AiRun = async () => ({
      response: [
        { id: 1, score: 3 },
        { id: 1, score: -3 },
      ],
    });
    const { scores } = await new WorkersAiBgeReranker(run, "m").rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    expect(scores).toHaveLength(1);
    expect(scores[0]!.score).toBeGreaterThan(0.5); // sigmoid(3), not sigmoid(-3)
  });

  it("degrades to no scores on a malformed response, but still reports the spend", async () => {
    for (const junk of [null, "nope", 42, {}, { response: "not-an-array" }, { response: [1, null, "x"] }]) {
      const run: AiRun = async () => junk;
      const result = await new WorkersAiBgeReranker(run, "m").rerank({
        query: "q",
        candidates: CANDIDATES,
        topK: 3,
        timeoutMs: 300,
      });
      expect(result.scores).toEqual([]);
      // The call happened, so the Neurons were spent (§14.3).
      expect(result.usage?.model).toBe("m");
    }
  });

  it("reports input tokens covering the query and every rerank view (§14.3)", async () => {
    const run: AiRun = async () => ({ response: [] });
    const { usage } = await new WorkersAiBgeReranker(run, "bge").rerank({
      query: "abcd", // 1 token
      // 4 chars = 1 token each under core.estimateTokens
      candidates: [
        { id: "1", text: "aaaa" },
        { id: "2", text: "aaaaaaaa" }, // 2 tokens
      ],
      topK: 2,
      timeoutMs: 300,
    });
    expect(usage).toEqual({ provider: WORKERS_AI_PROVIDER, model: "bge", inputTokens: 4 });
  });

  it("does not call the model at all for an empty candidate list", async () => {
    const run = vi.fn<AiRun>(async () => ({ response: [] }));
    const result = await new WorkersAiBgeReranker(run, "m").rerank({
      query: "q",
      candidates: [],
      topK: 8,
      timeoutMs: 300,
    });
    expect(run).not.toHaveBeenCalled();
    expect(result.scores).toEqual([]);
    expect(result.usage).toBeUndefined(); // nothing was spent, so nothing is metered
  });

  it("never asks for fewer than one result", async () => {
    const run = vi.fn<AiRun>(async () => ({ response: [] }));
    await new WorkersAiBgeReranker(run, "m").rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 0,
      timeoutMs: 300,
    });
    expect(run.mock.calls[0]![1]).toMatchObject({ top_k: 1 });
  });

  it("refuses to construct without a model id (§13: never hard-coded)", () => {
    expect(() => new WorkersAiBgeReranker(async () => ({}), "")).toThrow(/model id/);
  });
});

describe("NoopReranker — degraded mode keeps the fused order (§15.3 step 2)", () => {
  // Held as the port type: the noop legitimately ignores its arguments, and
  // callers only ever see it through `Reranker`.
  const noop: Reranker = new NoopReranker();

  it("returns no scores and reports no spend", async () => {
    const result = await noop.rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 8,
      timeoutMs: 300,
    });
    expect(result).toEqual({ scores: [] });
    expect(result.usage).toBeUndefined();
  });

  it("leaves the RRF order untouched when core consumes its output", async () => {
    const { scores } = await noop.rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    const fused = [
      { id: "chunk-a", rrfScore: 0.9 },
      { id: "chunk-b", rrfScore: 0.5 },
      { id: "chunk-c", rrfScore: 0.1 },
    ];
    expect(orderAfterRerank(fused, scores).map((o) => o.id)).toEqual([
      "chunk-a",
      "chunk-b",
      "chunk-c",
    ]);
  });

  it("does not turn 'reranking is off' into 'the corpus has no answer'", async () => {
    const { scores } = await noop.rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    expect(shouldAbstain(scores, 0.15)).toBe(false);
  });
});

describe("parseIndexOrder", () => {
  it("parses a bare JSON array", () => {
    expect(parseIndexOrder("[2, 0, 1]", 3)).toEqual([2, 0, 1]);
  });

  it("parses an array wrapped in markdown or prose", () => {
    expect(parseIndexOrder("```json\n[1, 0]\n```", 2)).toEqual([1, 0]);
    expect(parseIndexOrder("Sure! The order is [0, 2, 1] — most relevant first.", 3)).toEqual([
      0, 2, 1,
    ]);
  });

  it("drops out-of-range, non-integral and duplicate entries", () => {
    expect(parseIndexOrder("[5, 1, 1, -2, 0.5, 0]", 3)).toEqual([1, 0]);
  });

  it("returns null when nothing usable survives", () => {
    expect(parseIndexOrder("[]", 3)).toBeNull();
    expect(parseIndexOrder("[9, 8]", 3)).toBeNull();
    expect(parseIndexOrder("no array here", 3)).toBeNull();
    expect(parseIndexOrder("[not json]", 3)).toBeNull();
    expect(parseIndexOrder("]", 3)).toBeNull();
  });
});

describe("GeminiListwiseReranker", () => {
  function makeLlm(result: LlmResult): LlmProvider & { calls: unknown[] } {
    const calls: unknown[] = [];
    return {
      calls,
      generate: async (req: unknown) => {
        calls.push(req);
        return result;
      },
    } as unknown as LlmProvider & { calls: unknown[] };
  }

  it("turns the returned order into rank-derived scores", async () => {
    const llm = makeLlm(llmResult("[2, 0, 1]"));
    const { scores } = await new GeminiListwiseReranker(llm, { model: "m" }).rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    // (n - rank) / n with n = 3 → 1.0, 2/3, 1/3
    expect(scores).toEqual([
      { id: "chunk-c", score: 1 },
      { id: "chunk-a", score: 2 / 3 },
      { id: "chunk-b", score: 1 / 3 },
    ]);
  });

  it("caps the call at 20 candidates (§8.4)", async () => {
    const many: RerankCandidate[] = Array.from({ length: 45 }, (_, i) => ({
      id: `c${i}`,
      text: `passage ${i}`,
    }));
    const llm = makeLlm(llmResult("[0]"));
    await new GeminiListwiseReranker(llm, { model: "m" }).rerank({
      query: "q",
      candidates: many,
      topK: 8,
      timeoutMs: 300,
    });
    const req = (llm.calls[0] as { prompt: string }).prompt;
    expect(req).toContain(`[${LISTWISE_MAX_CANDIDATES - 1}] passage 19`);
    expect(req).not.toContain("passage 20");
  });

  it("asks for temperature 0 — a citation order must be reproducible (§16.3)", async () => {
    const llm = makeLlm(llmResult("[0]"));
    await new GeminiListwiseReranker(llm, { model: "m" }).rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    expect(llm.calls[0]).toMatchObject({ model: "m", temperature: 0 });
  });

  it("passes the timeout through to the provider", async () => {
    const llm = makeLlm(llmResult("[0]"));
    await new GeminiListwiseReranker(llm, { model: "m" }).rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 250,
    });
    expect(llm.calls[0]).toMatchObject({ timeoutMs: 250 });
  });

  it("reports the spend even when the answer is unparseable (§14.3)", async () => {
    const llm = makeLlm(llmResult("I cannot rank these passages."));
    const result = await new GeminiListwiseReranker(llm, { model: "m" }).rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    expect(result.scores).toEqual([]); // degrades to RRF order
    expect(result.usage).toEqual({
      provider: "gemini",
      model: "gemini-3.1-flash-lite",
      inputTokens: 120,
      cached: false,
    });
  });

  it("forwards the injected tenant-scoped cache key (§8.5, §12.3 rule 5)", async () => {
    const llm = makeLlm(llmResult("[0]"));
    const cacheKeyFor = vi.fn(async () => "llm|tenant-1|m|rerank-v1|abc123");
    await new GeminiListwiseReranker(llm, { model: "m", cacheKeyFor }).rerank({
      query: "q",
      candidates: CANDIDATES,
      topK: 3,
      timeoutMs: 300,
    });
    expect(cacheKeyFor).toHaveBeenCalledWith({
      query: "q",
      candidateIds: ["chunk-a", "chunk-b", "chunk-c"],
    });
    expect(llm.calls[0]).toMatchObject({ cacheKey: "llm|tenant-1|m|rerank-v1|abc123" });
  });

  it("does not call the LLM for an empty candidate list", async () => {
    const llm = makeLlm(llmResult("[0]"));
    const result = await new GeminiListwiseReranker(llm, { model: "m" }).rerank({
      query: "q",
      candidates: [],
      topK: 3,
      timeoutMs: 300,
    });
    expect(llm.calls).toEqual([]);
    expect(result).toEqual({ scores: [] });
  });

  it("refuses to construct without a model id", () => {
    expect(() => new GeminiListwiseReranker(makeLlm(llmResult("[]")), { model: "" })).toThrow(
      /model id/,
    );
  });
});

describe("createReranker — configuration fails loudly, requests degrade quietly", () => {
  it("defaults to noop when unset", () => {
    expect(createReranker({ adapter: undefined }).adapter).toBe("noop");
    expect(createReranker({ adapter: "noop" }).adapter).toBe("noop");
  });

  it("builds the Workers AI adapter with the default model", () => {
    const reranker = createReranker({ adapter: "workers_ai", aiRun: async () => ({}) });
    expect(reranker.adapter).toBe("workers_ai");
  });

  it("throws when workers_ai is configured without the AI binding", async () => {
    // A missing binding is a deploy misconfiguration. Returning a noop here would
    // hide it as a permanently degraded rerank that still returns HTTP 200.
    expect(() => createReranker({ adapter: "workers_ai" })).toThrow(/AI binding/);
  });

  it("throws when gemini_listwise is missing its provider or model", () => {
    const llm: LlmProvider = { generate: async () => llmResult("[]") };
    expect(() => createReranker({ adapter: "gemini_listwise" })).toThrow(/LlmProvider/);
    expect(() => createReranker({ adapter: "gemini_listwise", llm })).toThrow(/model id/);
    expect(createReranker({ adapter: "gemini_listwise", llm, listwiseModel: "m" }).adapter).toBe(
      "gemini_listwise",
    );
  });

  it("throws on an unknown adapter name rather than silently noop-ing", () => {
    expect(() => createReranker({ adapter: "cohere" })).toThrow(/unknown RERANKER_ADAPTER/);
  });
});
