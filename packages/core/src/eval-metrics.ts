/**
 * Retrieval eval metrics (agent.md §16.3) — recall@k, MRR, nDCG@k.
 *
 * Pure functions over ranked id lists, like `fusion.ts`: no I/O, no clock, no
 * vendor types. They live in core because every quality claim the roadmap makes
 * is computed with them — "BM25 + vector beat either alone" (Phase 1 accept),
 * "fused+rerank shows a measurable nDCG gain" (Phase 2 accept), and the CI
 * regression gate ("fail if any headline metric regresses vs `main`"). If these
 * are subtly wrong, every one of those claims is wrong, so they are the most
 * heavily unit-tested math in the repo.
 *
 * Conventions, stated once:
 *   * `ranked` is best-first. Duplicate ids are collapsed to their first
 *     (best) occurrence — a channel that returns the same chunk twice must not
 *     be able to inflate its own recall.
 *   * `gold` is a set: order inside it is irrelevant, duplicates ignored.
 *   * A case with NO gold ids cannot be scored (recall would be 0/0). Those are
 *     reported as `skipped`, never as a zero — `evals/retrieval/golden.jsonl`
 *     ships placeholder rows with `expected_chunk_ids: []` and they must not
 *     drag a channel's mean down.
 *   * nDCG uses exponential gains, `(2^gain - 1) / log2(rank + 1)`, with the
 *     ideal ranking built from the gains actually available at this k. With the
 *     default binary gains (1 for gold, 0 otherwise) that reduces to the
 *     familiar `1 / log2(rank + 1)` form.
 */

import type { ChannelName, FusedHit } from "./fusion.js";

/** One eval case: a query, the ids the retrieval run returned, and the truth. */
export interface ScoredCase {
  caseId: string;
  /** Best-first chunk ids returned by the run being measured. */
  ranked: readonly string[];
  /** Ground-truth chunk ids. Empty means "cannot be scored" (see above). */
  gold: readonly string[];
  /** Cut-off for recall@k / nDCG@k. §16.3 reports per k, so it is a parameter. */
  k: number;
  /** Graded relevance; defaults to 1 for every gold id. */
  gains?: Readonly<Record<string, number>>;
}

export interface CaseMetrics {
  caseId: string;
  k: number;
  recallAtK: number;
  mrr: number;
  ndcgAtK: number;
}

/** Per-channel (or per-configuration) aggregate over the cases that scored. */
export interface RunReport {
  /** e.g. "vector", "bm25", "fused", "fused+rerank". */
  name: string;
  k: number;
  scored: number;
  /** Cases excluded because they had no gold ids. */
  skipped: number;
  meanRecallAtK: number;
  meanMrr: number;
  meanNdcgAtK: number;
}

export function assertPositiveK(k: number): void {
  if (!Number.isFinite(k) || k < 1) {
    throw new RangeError(`eval metrics: k must be >= 1, got ${String(k)}`);
  }
}

/** Collapse duplicates, keeping the first (best-ranked) occurrence. */
function dedupeBestFirst(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * recall@k = |relevant ∩ retrieved@k| / |relevant|, or `null` when there is no
 * relevant set to recall against.
 */
export function recallAtK(
  ranked: readonly string[],
  gold: readonly string[],
  k: number,
): number | null {
  assertPositiveK(k);
  const goldSet = new Set(gold);
  if (goldSet.size === 0) return null;
  const top = dedupeBestFirst(ranked).slice(0, k);
  let hits = 0;
  for (const id of top) if (goldSet.has(id)) hits += 1;
  return hits / goldSet.size;
}

/**
 * precision@k, or `null` when unscorable. The denominator here is the retrieved
 * count, so an empty gold set would arithmetically give 0 — but "nothing was
 * labelled relevant" is not the same claim as "nothing retrieved was relevant",
 * so it reports `null` like every other metric in this file.
 */
export function precisionAtK(
  ranked: readonly string[],
  gold: readonly string[],
  k: number,
): number | null {
  assertPositiveK(k);
  const goldSet = new Set(gold);
  if (goldSet.size === 0) return null;
  const top = dedupeBestFirst(ranked).slice(0, k);
  if (top.length === 0) return null;
  let hits = 0;
  for (const id of top) if (goldSet.has(id)) hits += 1;
  return hits / top.length;
}

/**
 * Mean Reciprocal Rank of the FIRST relevant hit over the whole ranking (not
 * just the top k — MRR is conventionally uncut, and a run that buries the answer
 * at rank 30 should still report 1/30 rather than 0). `null` when unscorable.
 */
export function mrr(ranked: readonly string[], gold: readonly string[]): number | null {
  const goldSet = new Set(gold);
  if (goldSet.size === 0) return null;
  const ids = dedupeBestFirst(ranked);
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    if (id !== undefined && goldSet.has(id)) return 1 / (i + 1);
  }
  return 0;
}

function gainOf(id: string, gains: Readonly<Record<string, number>> | undefined, goldSet: ReadonlySet<string>): number {
  if (gains) return gains[id] ?? 0;
  return goldSet.has(id) ? 1 : 0;
}

function dcg(gains: readonly number[]): number {
  let total = 0;
  gains.forEach((gain, index) => {
    total += (2 ** gain - 1) / Math.log2(index + 2);
  });
  return total;
}

/**
 * nDCG@k. The ideal ranking is the best ordering of the gains that exist for
 * this case (gold ids, or the explicit `gains` map) truncated to k, so a case
 * with 3 gold ids and k=10 can still reach 1.0. Returns `null` when there is
 * nothing relevant to rank.
 */
export function ndcgAtK(
  ranked: readonly string[],
  gold: readonly string[],
  k: number,
  gains?: Readonly<Record<string, number>>,
): number | null {
  assertPositiveK(k);
  const goldSet = new Set(gold);
  const available = gains
    ? Object.entries(gains)
        .filter(([, g]) => g > 0)
        .map(([id, g]) => ({ id, gain: g }))
    : [...goldSet].map((id) => ({ id, gain: 1 }));
  if (available.length === 0) return null;

  const top = dedupeBestFirst(ranked).slice(0, k);
  const actual = dcg(top.map((id) => gainOf(id, gains, goldSet)));
  const ideal = dcg(
    available
      .map((entry) => entry.gain)
      .sort((a, b) => b - a)
      .slice(0, k),
  );
  if (ideal === 0) return null;
  return actual / ideal;
}

/**
 * Score one case. `null` when the case has no ground truth to score against,
 * which the caller must count as `skipped` rather than as a failure.
 */
export function scoreCase(input: ScoredCase): CaseMetrics | null {
  const { caseId, ranked, k, gains } = input;
  // Graded gains alone define relevance too: an id with gain > 0 is gold. That
  // keeps `gold` and `gains` from disagreeing about what counts as relevant.
  const gold =
    input.gold.length > 0
      ? input.gold
      : Object.entries(gains ?? {})
          .filter(([, g]) => g > 0)
          .map(([id]) => id);
  const recall = recallAtK(ranked, gold, k);
  const reciprocal = mrr(ranked, gold);
  const ndcg = ndcgAtK(ranked, gold, k, gains);
  if (recall === null || reciprocal === null || ndcg === null) return null;
  return { caseId, k, recallAtK: recall, mrr: reciprocal, ndcgAtK: ndcg };
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/**
 * Aggregate scored cases into one report line. `name` is what the roadmap talks
 * about: "vector", "bm25", "fused", "fused+rerank".
 */
export function summarizeRun(name: string, cases: readonly ScoredCase[]): RunReport {
  const scored: CaseMetrics[] = [];
  let skipped = 0;
  let k = 0;
  for (const c of cases) {
    k = c.k;
    const metrics = scoreCase(c);
    if (metrics === null) {
      skipped += 1;
      continue;
    }
    scored.push(metrics);
  }
  return {
    name,
    k,
    scored: scored.length,
    skipped,
    meanRecallAtK: mean(scored.map((m) => m.recallAtK)),
    meanMrr: mean(scored.map((m) => m.mrr)),
    meanNdcgAtK: mean(scored.map((m) => m.ndcgAtK)),
  };
}

/**
 * Derive the per-channel rankings that `fuseRankings()` already computes but
 * does not return to users (§8.3 keeps `ranks` internal). This is how one
 * retrieval run yields "vector-only", "bm25-only" and "fused" columns without
 * three round trips — and therefore how the Phase 1 acceptance claim
 * "BM25 + vector outperform either alone" gets measured.
 */
export function rankingsFromFused(
  hits: readonly FusedHit[],
): { fused: string[]; perChannel: Record<ChannelName, string[]> } {
  const perChannel: Record<ChannelName, string[]> = { vector: [], bm25: [], graph: [] };
  for (const name of Object.keys(perChannel) as ChannelName[]) {
    perChannel[name] = hits
      .filter((h) => h.ranks[name] !== undefined)
      .sort((a, b) => (a.ranks[name] ?? 0) - (b.ranks[name] ?? 0))
      .map((h) => h.id);
  }
  return { fused: hits.map((h) => h.id), perChannel };
}

export interface RegressionFailure {
  name: string;
  metric: "meanRecallAtK" | "meanMrr" | "meanNdcgAtK";
  baseline: number;
  current: number;
  drop: number;
}

export interface GateResult {
  ok: boolean;
  failures: RegressionFailure[];
}

/**
 * CI regression gate (§16.3): fail when any headline metric drops by more than
 * `maxDrop` (absolute, on a 0..1 scale) versus the baseline from `main`. A run
 * that disappears from the comparison is a failure too — silently dropping
 * "fused+rerank" from the report must not pass the gate.
 */
export function regressionGate(
  baseline: readonly RunReport[],
  current: readonly RunReport[],
  maxDrop: number,
): GateResult {
  const byName = new Map(current.map((r) => [r.name, r]));
  const failures: RegressionFailure[] = [];
  for (const before of baseline) {
    const after = byName.get(before.name);
    if (!after) {
      failures.push({
        name: before.name,
        metric: "meanNdcgAtK",
        baseline: before.meanNdcgAtK,
        current: 0,
        drop: before.meanNdcgAtK,
      });
      continue;
    }
    for (const metric of ["meanRecallAtK", "meanMrr", "meanNdcgAtK"] as const) {
      const drop = before[metric] - after[metric];
      if (drop > maxDrop) {
        failures.push({ name: before.name, metric, baseline: before[metric], current: after[metric], drop });
      }
    }
  }
  return { ok: failures.length === 0, failures };
}

/**
 * The Phase 2 acceptance claim, expressed once so it cannot be reinterpreted
 * later: reranking must improve nDCG over the same fused candidate list.
 */
export function rerankGain(fusedOnly: RunReport, fusedPlusRerank: RunReport): number {
  return fusedPlusRerank.meanNdcgAtK - fusedOnly.meanNdcgAtK;
}
