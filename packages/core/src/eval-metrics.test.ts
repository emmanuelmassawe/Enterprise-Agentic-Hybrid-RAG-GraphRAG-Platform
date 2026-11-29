import { describe, expect, it } from "vitest";
import {
  assertPositiveK,
  mrr,
  ndcgAtK,
  precisionAtK,
  rankingsFromFused,
  recallAtK,
  regressionGate,
  rerankGain,
  scoreCase,
  summarizeRun,
  type RunReport,
  type ScoredCase,
} from "./eval-metrics.js";
import { fuseRankings } from "./fusion.js";

/**
 * Every expected number below is hand-computed in a comment. These metrics are
 * the only evidence for the roadmap's quality claims (§16.3, Phase 1/2 accept),
 * so the arithmetic is written out rather than re-derived with the same code.
 */
describe("recallAtK", () => {
  it("counts only gold ids inside the cut-off", () => {
    // gold {b,d}: k=1 -> [a] = 0/2; k=2 -> [a,b] = 1/2; k=4 -> [a,b,c,d] = 2/2.
    expect(recallAtK(["a", "b", "c", "d"], ["b", "d"], 1)).toBe(0);
    expect(recallAtK(["a", "b", "c", "d"], ["b", "d"], 2)).toBe(0.5);
    expect(recallAtK(["a", "b", "c", "d"], ["b", "d"], 4)).toBe(1);
  });

  it("collapses duplicate ids so a channel cannot inflate its own recall", () => {
    // Without dedupe [a,a] would fill k=2 and miss b; with dedupe it is [a,b].
    expect(recallAtK(["a", "a", "b"], ["b"], 2)).toBe(1);
  });

  it("ignores order and duplicates in the gold set", () => {
    expect(recallAtK(["b", "a"], ["a", "b", "b"], 2)).toBe(1);
  });

  it("returns null when the case has no ground truth", () => {
    expect(recallAtK(["a"], [], 5)).toBeNull();
  });

  it("rejects a non-positive cut-off", () => {
    expect(() => assertPositiveK(0)).toThrow(RangeError);
    expect(() => recallAtK(["a"], ["a"], -1)).toThrow(RangeError);
  });
});

describe("precisionAtK", () => {
  it("is the share of the cut-off that is relevant", () => {
    // k=2 -> [a,b] with b gold = 1/2; k=3 -> [a,b,c] = 1/3.
    expect(precisionAtK(["a", "b", "c"], ["b"], 2)).toBe(0.5);
    expect(precisionAtK(["a", "b", "c"], ["b"], 3)).toBeCloseTo(1 / 3, 10);
  });

  it("is null for an empty ranking and for an empty gold set", () => {
    expect(precisionAtK([], ["b"], 5)).toBeNull();
    expect(precisionAtK(["a"], [], 5)).toBeNull();
  });
});

describe("mrr", () => {
  it("is the reciprocal rank of the first relevant hit", () => {
    expect(mrr(["a", "b", "c"], ["b"])).toBe(0.5);
    expect(mrr(["a", "b", "c"], ["c", "z"])).toBeCloseTo(1 / 3, 10);
  });

  it("is not cut off at k: a buried answer still scores", () => {
    expect(mrr(["a", "b", "c", "d", "e"], ["e"])).toBe(0.2);
  });

  it("is 0 when nothing relevant was returned, null when unscorable", () => {
    expect(mrr(["a", "b"], ["z"])).toBe(0);
    expect(mrr(["a"], [])).toBeNull();
  });
});

describe("ndcgAtK", () => {
  it("matches 1/log2(rank+1) for binary gains", () => {
    // gold {b} at rank 2: DCG = 1/log2(3) = 0.630930; IDCG = 1/log2(2) = 1.
    expect(ndcgAtK(["a", "b", "c"], ["b"], 3)).toBeCloseTo(1 / Math.log2(3), 10);
  });

  it("is 1.0 when the first gold id leads the ranking", () => {
    expect(ndcgAtK(["b", "a", "c"], ["b"], 3)).toBe(1);
  });

  it("uses exponential gains and the ideal ordering of the available gains", () => {
    // gains a=3, b=2; ranked [b,a,c] with k=3:
    //   DCG  = (2^2-1)/log2(2) + (2^3-1)/log2(3) = 3 + 7/1.584963 = 7.416509
    //   IDCG = (2^3-1)/log2(2) + (2^2-1)/log2(3) = 7 + 3/1.584963 = 8.892788
    //   nDCG = 0.833991
    const gains = { a: 3, b: 2 };
    expect(ndcgAtK(["b", "a", "c"], ["a", "b"], 3, gains)).toBeCloseTo(0.8339913, 6);
  });

  it("truncates the ideal ranking to k, so a perfect top-k still scores 1.0", () => {
    // 3 gold ids but k=1: DCG = 1/log2(2) = 1 and IDCG = 1 (best gain only).
    expect(ndcgAtK(["a", "b", "c"], ["a", "b", "c"], 1)).toBe(1);
  });

  it("is 0 when nothing relevant made the cut-off", () => {
    expect(ndcgAtK(["x", "y"], ["b"], 2)).toBe(0);
  });

  it("is null when there is no relevant id at all", () => {
    expect(ndcgAtK(["a"], [], 5)).toBeNull();
    expect(ndcgAtK(["a"], [], 5, { a: 0 })).toBeNull();
  });
});

describe("scoreCase", () => {
  const base: ScoredCase = { caseId: "r-1", ranked: ["a", "b", "c"], gold: ["b"], k: 3 };

  it("reports all three metrics for one case", () => {
    expect(scoreCase(base)).toEqual({
      caseId: "r-1",
      k: 3,
      recallAtK: 1,
      mrr: 0.5,
      ndcgAtK: expect.closeTo(1 / Math.log2(3), 10),
    });
  });

  it("is null when the case has no ground truth (so it is skipped, not zero)", () => {
    expect(scoreCase({ ...base, gold: [] })).toBeNull();
  });

  it("derives the gold set from graded gains when gold ids are absent", () => {
    const scored = scoreCase({ ...base, gold: [], gains: { c: 2 } });
    // Only c is relevant: recall 1/1, MRR 1/3, nDCG = (3/log2(4)) / (3/log2(2)) = 0.5.
    expect(scored?.recallAtK).toBe(1);
    expect(scored?.mrr).toBeCloseTo(1 / 3, 10);
    expect(scored?.ndcgAtK).toBeCloseTo(0.5, 10);
  });
});

describe("summarizeRun", () => {
  const cases: ScoredCase[] = [
    { caseId: "r-1", ranked: ["a", "b"], gold: ["a"], k: 5 }, // recall 1, mrr 1, nDCG 1
    { caseId: "r-2", ranked: ["z"], gold: [], k: 5 }, // unscorable -> skipped
    { caseId: "r-3", ranked: ["b", "a"], gold: ["a"], k: 5 }, // recall 1, mrr 0.5, nDCG = 1/log2(3)
  ];

  it("averages the scorable cases and counts the rest as skipped", () => {
    const report = summarizeRun("fused", cases);
    expect(report).toMatchObject({ name: "fused", k: 5, scored: 2, skipped: 1 });
    expect(report.meanRecallAtK).toBe(1);
    expect(report.meanMrr).toBe(0.75); // (1 + 0.5) / 2
    expect(report.meanNdcgAtK).toBeCloseTo((1 + 1 / Math.log2(3)) / 2, 10);
  });

  it("reports zeroes rather than NaN when nothing could be scored", () => {
    const report = summarizeRun("bm25", [{ caseId: "r-2", ranked: ["z"], gold: [], k: 5 }]);
    expect(report).toMatchObject({ scored: 0, skipped: 1, meanRecallAtK: 0, meanMrr: 0, meanNdcgAtK: 0 });
  });
});

describe("rankingsFromFused", () => {
  it("recovers each channel's ordering from one fused run", () => {
    const fused = fuseRankings({
      vector: [
        { id: "a", score: 0.9 },
        { id: "b", score: 0.8 },
      ],
      bm25: [
        { id: "b", score: 5 },
        { id: "c", score: 4 },
      ],
    });
    // RRF (k=60): b = 1/61 + 1/62, a = 1/61, c = 1/62 -> order b, a, c.
    expect(fused.map((h) => h.id)).toEqual(["b", "a", "c"]);

    const { fused: fusedIds, perChannel } = rankingsFromFused(fused);
    expect(fusedIds).toEqual(["b", "a", "c"]);
    expect(perChannel.vector).toEqual(["a", "b"]);
    expect(perChannel.bm25).toEqual(["b", "c"]);
    expect(perChannel.graph).toEqual([]);
  });

  it("feeds the per-channel lists straight back into the metrics", () => {
    const fused = fuseRankings({
      vector: [{ id: "a", score: 0.9 }],
      bm25: [{ id: "b", score: 5 }],
    });
    const { perChannel } = rankingsFromFused(fused);
    const gold = ["a"];
    // vector-only finds the gold id; bm25-only does not — the exact comparison
    // the Phase 1 acceptance criterion ("BM25 + vector outperform either alone")
    // is built from.
    expect(summarizeRun("vector", [{ caseId: "r-1", ranked: perChannel.vector, gold, k: 10 }]).meanRecallAtK).toBe(1);
    expect(summarizeRun("bm25", [{ caseId: "r-1", ranked: perChannel.bm25, gold, k: 10 }]).meanRecallAtK).toBe(0);
  });
});

describe("regressionGate", () => {
  const report = (name: string, ndcg: number, recall = 0.9, mrrValue = 0.9): RunReport => ({
    name,
    k: 10,
    scored: 4,
    skipped: 0,
    meanRecallAtK: recall,
    meanMrr: mrrValue,
    meanNdcgAtK: ndcg,
  });

  it("passes when nothing regressed beyond the threshold", () => {
    const gate = regressionGate([report("fused", 0.8)], [report("fused", 0.79)], 0.05);
    expect(gate.ok).toBe(true);
    expect(gate.failures).toEqual([]);
  });

  it("fails and names the metric that regressed", () => {
    const gate = regressionGate([report("fused", 0.8)], [report("fused", 0.6)], 0.05);
    expect(gate.ok).toBe(false);
    expect(gate.failures).toEqual([
      { name: "fused", metric: "meanNdcgAtK", baseline: 0.8, current: 0.6, drop: expect.closeTo(0.2, 10) },
    ]);
  });

  it("fails when a measured run disappears from the report", () => {
    const gate = regressionGate([report("fused+rerank", 0.85)], [], 0.05);
    expect(gate.ok).toBe(false);
    expect(gate.failures[0]?.name).toBe("fused+rerank");
  });

  it("passes on improvement, which is never a regression", () => {
    const gate = regressionGate([report("fused", 0.5)], [report("fused", 0.95)], 0.05);
    expect(gate.ok).toBe(true);
  });
});

describe("rerankGain", () => {
  it("is the nDCG difference the Phase 2 acceptance criterion asks for", () => {
    const fused: RunReport = { name: "fused", k: 10, scored: 4, skipped: 0, meanRecallAtK: 0.9, meanMrr: 0.8, meanNdcgAtK: 0.7 };
    const reranked: RunReport = { ...fused, name: "fused+rerank", meanNdcgAtK: 0.78 };
    expect(rerankGain(fused, reranked)).toBeCloseTo(0.08, 10);
  });
});
