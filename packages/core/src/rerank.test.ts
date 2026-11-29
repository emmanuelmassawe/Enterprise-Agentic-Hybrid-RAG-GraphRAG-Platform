import { describe, expect, it } from "vitest";
import {
  assembleContext,
  estimateTokens,
  mmrSelect,
  orderAfterRerank,
  rerankView,
  shouldAbstain,
  sigmoid,
  tokenOverlapSimilarity,
  truncateToTokens,
  type RerankCandidate,
} from "./rerank.js";

/**
 * §8.4 reranking arithmetic. Every expectation below is hand-computed in a
 * comment, because these functions decide the order the agent cites and how much
 * of the user's document reaches an LLM — the two things §16.3 measures
 * (citation precision, cost/query) and §21 Phase 2 accepts on (nDCG gain).
 */

describe("sigmoid — one score scale for every reranker adapter", () => {
  it("maps 0 to exactly 0.5", () => {
    expect(sigmoid(0)).toBe(0.5);
  });

  it("is symmetric, so τ_min calibration is not skewed (§3.4)", () => {
    // sigmoid(x) + sigmoid(-x) = 1
    expect(sigmoid(1) + sigmoid(-1)).toBeCloseTo(1, 12);
    expect(sigmoid(3.7) + sigmoid(-3.7)).toBeCloseTo(1, 12);
  });

  it("is monotonic increasing", () => {
    expect(sigmoid(-1)).toBeLessThan(sigmoid(0));
    expect(sigmoid(0)).toBeLessThan(sigmoid(1));
  });

  it("saturates at the ends and never returns NaN", () => {
    // BGE logits are unbounded; a huge negative logit must not produce NaN via
    // exp() overflow, or τ_min would compare against NaN and never abstain.
    expect(sigmoid(1000)).toBe(1);
    expect(sigmoid(-1000)).toBe(0);
    expect(sigmoid(Infinity)).toBe(1);
    expect(sigmoid(-Infinity)).toBe(0);
    expect(Number.isNaN(sigmoid(Number.NaN))).toBe(false);
  });

  it("matches the reference values", () => {
    // 1/(1+e^-1) = 0.7310585786…, e^-1/(1+e^-1) = 0.2689414214…
    expect(sigmoid(1)).toBeCloseTo(0.7310585786, 9);
    expect(sigmoid(-1)).toBeCloseTo(0.2689414214, 9);
  });
});

describe("estimateTokens — same heuristic as the ingestion side", () => {
  it("is ceil(len/4), never 0 for non-empty text", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("a")).toBe(1); // ceil(1/4) = 1
    expect(estimateTokens("abcd")).toBe(1); // ceil(4/4) = 1
    expect(estimateTokens("abcde")).toBe(2); // ceil(5/4) = 2
    expect(estimateTokens("a".repeat(400))).toBe(100);
  });
});

describe("truncateToTokens", () => {
  it("leaves text inside the budget alone", () => {
    expect(truncateToTokens("a".repeat(40), 100)).toBe("a".repeat(40));
  });

  it("cuts to the character boundary implied by the budget", () => {
    // 40 chars = 10 tokens; a 5-token budget is 20 characters.
    expect(truncateToTokens("a".repeat(40), 5)).toHaveLength(20);
  });

  it("returns empty for a non-positive budget", () => {
    expect(truncateToTokens("a".repeat(40), 0)).toBe("");
    expect(truncateToTokens("a".repeat(40), -3)).toBe("");
  });
});

describe("rerankView — section_path + first ≤ N tokens (§8.4)", () => {
  it("prepends the section path, which disambiguates identical chunks", () => {
    const view = rerankView({
      sectionPath: "H2 §4 Termination",
      text: "a".repeat(40),
      maxTokens: 10,
    });
    expect(view).toBe(`H2 §4 Termination\n${"a".repeat(40)}`);
  });

  it("truncates the body to the per-pair token cap (§3.4: BGE ≈ 512)", () => {
    const view = rerankView({ sectionPath: "H1 §2", text: "a".repeat(4000), maxTokens: 400 });
    // "H1 §2\n" + 1600 chars
    expect(view).toBe(`H1 §2\n${"a".repeat(1600)}`);
    expect(estimateTokens(view.split("\n")[1] ?? "")).toBeLessThanOrEqual(400);
  });

  it("omits a missing or blank section path rather than emitting a stray newline", () => {
    expect(rerankView({ sectionPath: null, text: "body", maxTokens: 10 })).toBe("body");
    expect(rerankView({ text: "body", maxTokens: 10 })).toBe("body");
    expect(rerankView({ sectionPath: "   ", text: "body", maxTokens: 10 })).toBe("body");
  });
});

describe("orderAfterRerank — rerank primary, RRF as tiebreaker (§8.4)", () => {
  const cands: RerankCandidate[] = [
    { id: "A", rrfScore: 0.9 },
    { id: "B", rrfScore: 0.8 },
    { id: "C", rrfScore: 0.7 },
    { id: "D", rrfScore: 0.6 },
  ];

  it("reorders by rerank score, not by fused rank", () => {
    // B and C outrank A even though fusion put A first: that reordering IS the
    // nDCG gain §21 Phase 2 accepts on.
    const ordered = orderAfterRerank(cands, [
      { id: "B", score: 0.95 },
      { id: "C", score: 0.9 },
      { id: "A", score: 0.1 },
    ]);
    expect(ordered.map((o) => o.id)).toEqual(["B", "C", "A", "D"]);
    expect(ordered.map((o) => o.reranked)).toEqual([true, true, true, false]);
  });

  it("appends unscored candidates in RRF order — a partial rerank degrades, never loses passages", () => {
    const ordered = orderAfterRerank(cands, [{ id: "C", score: 0.9 }]);
    // C is the only reranked one; A, B, D keep their fused order behind it.
    expect(ordered.map((o) => o.id)).toEqual(["C", "A", "B", "D"]);
    expect(ordered[3]?.score).toBeNull();
  });

  it("breaks a rerank tie on the RRF score", () => {
    const ordered = orderAfterRerank(
      [
        { id: "X", rrfScore: 0.5 },
        { id: "Y", rrfScore: 0.9 },
      ],
      [
        { id: "X", score: 0.8 },
        { id: "Y", score: 0.8 },
      ],
    );
    expect(ordered.map((o) => o.id)).toEqual(["Y", "X"]);
  });

  it("breaks a full tie on id, so the order is reproducible across runs (§16.3 gate)", () => {
    const ordered = orderAfterRerank(
      [
        { id: "b", rrfScore: 0.5 },
        { id: "a", rrfScore: 0.5 },
      ],
      [
        { id: "b", score: 0.8 },
        { id: "a", score: 0.8 },
      ],
    );
    expect(ordered.map((o) => o.id)).toEqual(["a", "b"]);
  });

  it("preserves every candidate and ignores scores for unknown ids", () => {
    const ordered = orderAfterRerank(cands, [
      { id: "B", score: 0.9 },
      { id: "NOT_A_CANDIDATE", score: 1 },
    ]);
    expect(ordered).toHaveLength(cands.length);
    expect(ordered.map((o) => o.id)).not.toContain("NOT_A_CANDIDATE");
  });

  it("with no scores at all, returns the fused order — §15.3 step 2", () => {
    const ordered = orderAfterRerank(cands, []);
    expect(ordered.map((o) => o.id)).toEqual(["A", "B", "C", "D"]);
    expect(ordered.every((o) => o.reranked === false)).toBe(true);
  });

  it("carries contentHash through so downstream dedupe still works", () => {
    const ordered = orderAfterRerank([{ id: "A", rrfScore: 1, contentHash: "h1" }], []);
    expect(ordered[0]?.contentHash).toBe("h1");
  });
});

describe("shouldAbstain — early-abstain signal (§8.4)", () => {
  it("abstains when the BEST score is below τ_min", () => {
    expect(shouldAbstain([{ id: "A", score: 0.1 }], 0.15)).toBe(true);
    expect(shouldAbstain([{ id: "A", score: 0.05 }], 0.15)).toBe(true);
  });

  it("uses the maximum, not the mean or the first", () => {
    // One strong passage is enough evidence to answer.
    expect(
      shouldAbstain(
        [
          { id: "A", score: 0.01 },
          { id: "B", score: 0.2 },
        ],
        0.15,
      ),
    ).toBe(false);
  });

  it("does not abstain at exactly τ_min (the rule is 'below')", () => {
    expect(shouldAbstain([{ id: "A", score: 0.15 }], 0.15)).toBe(false);
  });

  it("does NOT abstain when there are no scores — an outage is not evidence", () => {
    // If a downed reranker counted as "insufficient evidence", every outage
    // would produce a confident wrong claim about the user's corpus instead of a
    // degraded answer (§15.3 step 2 says fall back to RRF order).
    expect(shouldAbstain([], 0.15)).toBe(false);
  });
});

describe("mmrSelect — diversity without losing the top hit (§8.4)", () => {
  interface Item {
    id: string;
    text: string;
    rel: number;
  }
  const items: Item[] = [
    { id: "1", text: "alpha beta", rel: 0.9 },
    { id: "2", text: "alpha beta", rel: 0.8 }, // duplicate passage, different chunk
    { id: "3", text: "gamma delta", rel: 0.1 }, // distinct content, weak relevance
  ];
  const base = {
    key: (i: Item) => i.id,
    relevance: (i: Item) => i.rel,
    similarity: (a: Item, b: Item) => tokenOverlapSimilarity(a.text, b.text),
  };

  it("λ = 1 is pure relevance order", () => {
    expect(mmrSelect({ ...base, candidates: items, lambda: 1, k: 3 }).map((i) => i.id)).toEqual([
      "1",
      "2",
      "3",
    ]);
  });

  it("λ = 0 demotes the near-duplicate below the distinct passage", () => {
    // sim(2,1) = 1 (identical tokens) so item 2 scores -1; sim(3,1) = 0 so item 3
    // scores 0 and is picked second despite rel 0.1 vs 0.8.
    expect(mmrSelect({ ...base, candidates: items, lambda: 0, k: 3 }).map((i) => i.id)).toEqual([
      "1",
      "3",
      "2",
    ]);
  });

  it("never reorders the top hit: the first pick has nothing to be diverse against", () => {
    for (const lambda of [0, 0.3, 0.5, 1]) {
      const first = mmrSelect({ ...base, candidates: items, lambda, k: 1 })[0];
      expect(first?.id).toBe("1");
    }
  });

  it("returns fewer than k when candidates run out, and nothing for k = 0", () => {
    expect(mmrSelect({ ...base, candidates: items, lambda: 0.7, k: 99 })).toHaveLength(3);
    expect(mmrSelect({ ...base, candidates: items, lambda: 0.7, k: 0 })).toEqual([]);
    expect(mmrSelect({ ...base, candidates: [], lambda: 0.7, k: 5 })).toEqual([]);
  });

  it("selects a duplicate id only once", () => {
    const dupes: Item[] = [
      { id: "same", text: "alpha", rel: 0.9 },
      { id: "same", text: "beta", rel: 0.8 },
      { id: "other", text: "gamma", rel: 0.1 },
    ];
    expect(mmrSelect({ ...base, candidates: dupes, lambda: 1, k: 3 }).map((i) => i.id)).toEqual([
      "same",
      "other",
    ]);
  });

  it("is deterministic for equal MMR values (earliest input position wins)", () => {
    const equal: Item[] = [
      { id: "x", text: "one", rel: 0.5 },
      { id: "y", text: "two", rel: 0.5 },
    ];
    expect(mmrSelect({ ...base, candidates: equal, lambda: 0.5, k: 2 }).map((i) => i.id)).toEqual([
      "x",
      "y",
    ]);
  });
});

describe("tokenOverlapSimilarity — Jaccard over word tokens", () => {
  it("is 1 for identical token sets and 0 for disjoint ones", () => {
    expect(tokenOverlapSimilarity("alpha beta", "alpha beta")).toBe(1);
    expect(tokenOverlapSimilarity("alpha beta", "gamma delta")).toBe(0);
  });

  it("computes |A∩B| / |A∪B|", () => {
    // {a,b,c} ∩ {b,c,d} = 2, ∪ = 4 → 0.5
    expect(tokenOverlapSimilarity("a b c", "b c d")).toBe(0.5);
  });

  it("ignores case and punctuation, and treats duplicates as one token", () => {
    expect(tokenOverlapSimilarity("Alpha, beta!", "alpha BETA")).toBe(1);
    expect(tokenOverlapSimilarity("alpha alpha alpha", "alpha")).toBe(1);
  });

  it("is 0 when either side has no tokens", () => {
    expect(tokenOverlapSimilarity("", "alpha")).toBe(0);
    expect(tokenOverlapSimilarity("!!!", "alpha")).toBe(0);
  });
});

describe("assembleContext — top_k under a token budget (§8.4)", () => {
  const t = (tokens: number) => "a".repeat(tokens * 4); // estimateTokens → exactly `tokens`

  it("takes a prefix bounded by maxItems", () => {
    const out = assembleContext({
      ordered: [
        { id: "A", text: t(1) },
        { id: "B", text: t(1) },
        { id: "C", text: t(1) },
      ],
      maxItems: 2,
      tokenBudget: 100,
    });
    expect(out.items.map((i) => i.id)).toEqual(["A", "B"]);
    expect(out.dropped).toEqual(["C"]);
    expect(out.truncated).toBe(true);
    expect(out.totalTokens).toBe(2);
  });

  it("stops at the budget and reports every id it dropped", () => {
    const out = assembleContext({
      ordered: [
        { id: "A", text: t(1) },
        { id: "B", text: t(2) },
        { id: "C", text: t(1) },
        { id: "D", text: t(1) },
      ],
      maxItems: 8,
      tokenBudget: 4, // A=1, B=2, C=1 → 4 exactly; D would make 5
    });
    expect(out.items.map((i) => i.id)).toEqual(["A", "B", "C"]);
    expect(out.totalTokens).toBe(4);
    expect(out.dropped).toEqual(["D"]);
  });

  it("is a PREFIX: a later small passage never slips in past an over-budget one", () => {
    // X needs 3 of a 2-token budget; Y would fit. Including Y would put a
    // lower-ranked passage in the prompt while omitting a higher-ranked one, and
    // citations are reported in rank order (§16.3).
    const out = assembleContext({
      ordered: [
        { id: "X", text: t(3) },
        { id: "Y", text: t(1) },
      ],
      maxItems: 8,
      tokenBudget: 2,
    });
    expect(out.items).toEqual([]);
    expect(out.dropped).toEqual(["X", "Y"]);
    expect(out.truncated).toBe(true);
  });

  it("reports no truncation when everything fits", () => {
    const out = assembleContext({
      ordered: [{ id: "A", text: t(2) }],
      maxItems: 8,
      tokenBudget: 6000,
    });
    expect(out.truncated).toBe(false);
    expect(out.dropped).toEqual([]);
    expect(out.totalTokens).toBe(2);
  });

  it("accepts an injected estimator so a real tokenizer can replace the heuristic", () => {
    const out = assembleContext({
      ordered: [
        { id: "A", text: "any" },
        { id: "B", text: "any" },
        { id: "C", text: "any" },
      ],
      maxItems: 8,
      tokenBudget: 25,
      estimate: () => 10,
    });
    expect(out.items.map((i) => i.id)).toEqual(["A", "B"]);
    expect(out.totalTokens).toBe(20);
    expect(out.dropped).toEqual(["C"]);
  });
});
