/**
 * Reranker adapters (agent.md §8.4, §3.4).
 *
 * Three implementations of the same port, chosen by config
 * (`RERANKER_ADAPTER`): Workers AI cross-encoder by default, an optional
 * listwise Gemini fallback, and a noop for degraded mode.
 *
 * Two rules shape this file:
 *
 * 1. **A rerank is a paid call**, so every adapter that spends reports
 *    `usage` — §14.3 ("every paid call produces a usage event") has to keep
 *    holding in Phase 2, and `prices.yaml` already carries a `reranker` row.
 *    That includes the case where the model answered and we could not parse it:
 *    the tokens were still spent.
 * 2. **A reranker that fails is not an error.** It returns no scores, and
 *    `core.orderAfterRerank` keeps the fused order while the module records
 *    `degraded: ["rerank"]` (§15.3 step 2). Reranking improves ordering; it must
 *    never be the reason a search returns nothing.
 */

import { estimateTokens, sigmoid } from "@platform/core";
import type { LlmProvider, RerankCandidate, Reranker, RerankResult } from "../ports/index.js";

/** §3.4 / §8.4: the default cross-encoder. Overridable by config (§13). */
export const DEFAULT_RERANK_MODEL = "@cf/baai/bge-reranker-base";

/** §8.4: a listwise LLM call orders at most this many candidates. */
export const LISTWISE_MAX_CANDIDATES = 20;

/** Provider label used in `usage_events` for Workers AI spend (§14.3). */
export const WORKERS_AI_PROVIDER = "workers-ai";

/**
 * The narrowest slice of the Workers AI binding this adapter needs.
 *
 * Declared structurally rather than as `Ai` for two reasons: the binding's
 * `run()` is a set of generic overloads that a fake cannot satisfy, and §13
 * forbids hard-coding model ids — so the model arrives as a plain `string`,
 * which routes to the binding's unknown-model overload anyway.
 */
export interface AiRun {
  (model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/**
 * `WorkersAiBgeReranker` — the default (§8.4).
 *
 * §3.4 records the two facts that make this adapter easy to get wrong: the
 * input is `{query, contexts: [{text}], top_k}`, and **response entries refer to
 * contexts by ARRAY INDEX**, not by any id we sent. So the mapping back to chunk
 * ids is positional, and an off-by-one there would silently reorder a user's
 * search results rather than fail — which is why the index handling is the most
 * heavily tested part of this file.
 *
 * Scores are raw logits and are mapped through `core.sigmoid` onto the one [0,1]
 * scale `earlyAbstainScore` is calibrated against (§3.4).
 */
export class WorkersAiBgeReranker implements Reranker {
  readonly adapter = "workers_ai" as const;

  constructor(
    private readonly run: AiRun,
    private readonly model: string,
  ) {
    if (!model) {
      // Fail fast at composition time rather than sending an empty model id and
      // reporting the resulting error as a degraded rerank forever (§17 rule 5).
      throw new Error("WorkersAiBgeReranker: a rerank model id is required (§13: never hard-coded)");
    }
  }

  async rerank(params: {
    query: string;
    candidates: readonly RerankCandidate[];
    topK: number;
    timeoutMs: number;
  }): Promise<RerankResult> {
    if (params.candidates.length === 0) {
      // No call at all: an empty rerank would still burn Neurons (§14.1).
      return { scores: [] };
    }

    const contexts = params.candidates.map((c) => ({ text: c.text }));
    const response = await this.run(this.model, {
      query: params.query,
      contexts,
      // Never ask for more results than we sent, and never more than requested.
      top_k: Math.max(1, Math.min(params.topK, params.candidates.length)),
    });

    const inputTokens =
      estimateTokens(params.query) +
      params.candidates.reduce((sum, c) => sum + estimateTokens(c.text), 0);
    const usage = { provider: WORKERS_AI_PROVIDER, model: this.model, inputTokens };

    const scores: Array<{ id: string; score: number }> = [];
    const seen = new Set<string>();

    for (const entry of extractRerankEntries(response)) {
      // `id` is the INDEX into `contexts` (§3.4). Anything out of range or
      // non-integral is a malformed response: skip it rather than misattribute
      // one chunk's score to another, which would be invisible in the result.
      const index = entry.index;
      if (!Number.isInteger(index) || index < 0 || index >= params.candidates.length) continue;
      const candidate = params.candidates[index];
      if (!candidate) continue;
      if (!Number.isFinite(entry.score)) continue;
      // A duplicate index would double-count one chunk; first occurrence wins.
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      scores.push({ id: candidate.id, score: sigmoid(entry.score) });
    }

    return { scores, usage };
  }
}

/** Pull `{index, score}` pairs out of whatever shape the binding returned. */
function extractRerankEntries(response: unknown): Array<{ index: number; score: number }> {
  if (typeof response !== "object" || response === null) return [];
  const raw = (response as { response?: unknown }).response;
  if (!Array.isArray(raw)) return [];

  const out: Array<{ index: number; score: number }> = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as { id?: unknown; score?: unknown };
    // `id` is optional in the binding's own type, so an entry without it cannot
    // be attributed to any context — skip rather than assume index 0.
    if (typeof record.id !== "number") continue;
    const score = typeof record.score === "number" ? record.score : Number.NaN;
    out.push({ index: record.id, score });
  }
  return out;
}

/**
 * `GeminiListwiseReranker` — the optional premium/fallback adapter (§8.4).
 *
 * One cheap-model call that orders ≤ 20 candidates. It costs more latency and
 * tokens than the cross-encoder, so it is opt-in.
 *
 * IMPORTANT and honest: a listwise model returns an ORDER, not calibrated
 * scores. The scores below are derived from rank (`(n - rank) / n`), so they are
 * monotone and comparable *within one call* but NOT comparable with BGE logits —
 * `earlyAbstainScore` must be calibrated per adapter (§8.4 says τ_min is
 * "calibrated on evals"). Abstaining on a rank-derived 1.0 would mean the
 * listwise adapter never abstains, so a deployment using it should set τ_min
 * from its own eval run.
 */
export class GeminiListwiseReranker implements Reranker {
  readonly adapter = "gemini_listwise" as const;

  constructor(
    private readonly llm: LlmProvider,
    private readonly options: {
      model: string;
      maxOutputTokens?: number;
      /**
       * Builds the §8.5 LLM cache key. Injected because the key must be
       * tenant-scoped (§12.3 rule 5) and hashed rather than logged (§12.4), and
       * neither the tenant nor WebCrypto belongs in this adapter's signature.
       */
      cacheKeyFor?: (input: { query: string; candidateIds: readonly string[] }) => Promise<string>;
    },
  ) {
    if (!options.model) {
      throw new Error("GeminiListwiseReranker: a model id is required (§13: never hard-coded)");
    }
  }

  async rerank(params: {
    query: string;
    candidates: readonly RerankCandidate[];
    topK: number;
    timeoutMs: number;
  }): Promise<RerankResult> {
    if (params.candidates.length === 0) return { scores: [] };

    // §8.4 caps a listwise call; anything beyond it stays in RRF order.
    const considered = params.candidates.slice(0, LISTWISE_MAX_CANDIDATES);
    const passages = considered
      .map((c, i) => `[${i}] ${c.text}`)
      .join("\n\n");

    const cacheKey = await this.options.cacheKeyFor?.({
      query: params.query,
      candidateIds: considered.map((c) => c.id),
    });

    const result = await this.llm.generate({
      model: this.options.model,
      system:
        "You are a search relevance judge. Order the numbered passages by how well " +
        "each answers the query. Reply with ONLY a JSON array of passage numbers, " +
        "most relevant first. No prose, no markdown.",
      prompt: `Query: ${params.query}\n\nPassages:\n${passages}\n\nJSON array of passage numbers:`,
      maxOutputTokens: this.options.maxOutputTokens ?? 256,
      // Low temperature: an ordering used for citations must be reproducible, or
      // the §16.3 regression gate compares two different rankings.
      temperature: 0,
      timeoutMs: params.timeoutMs,
      ...(cacheKey ? { cacheKey } : {}),
    });

    const usage = {
      provider: result.provider,
      model: result.model,
      inputTokens: result.inputTokens,
      cached: result.cached,
    };

    const order = parseIndexOrder(result.text, considered.length);
    if (order === null) {
      // Unparseable output (§7.4 `llm_invalid_output`): degrade to RRF order,
      // but the tokens were spent, so usage is still reported (§14.3).
      return { scores: [], usage };
    }

    const n = order.length;
    return {
      scores: order.map((index, rank) => ({
        id: considered[index]!.id,
        // Rank-derived, ordinal — see the class comment about τ_min.
        score: (n - rank) / n,
      })),
      usage,
    };
  }
}

/**
 * Parse "most relevant first" passage numbers out of a model reply.
 *
 * Returns null when the reply is not a usable ordering, so the caller can
 * distinguish "the model said something odd" from "the model ranked nothing".
 * Out-of-range, non-integral and duplicate numbers are dropped rather than
 * trusted; if nothing survives, the reply is rejected wholesale.
 */
export function parseIndexOrder(text: string, candidateCount: number): number[] | null {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;

  const seen = new Set<number>();
  const order: number[] = [];
  for (const item of parsed) {
    if (typeof item !== "number" || !Number.isInteger(item)) continue;
    if (item < 0 || item >= candidateCount) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    order.push(item);
  }
  return order.length === 0 ? null : order;
}

/**
 * `NoopReranker` — degraded mode (§8.4) and the default until a reranker is
 * configured.
 *
 * It returns NO scores rather than echoing the input order, and that is the
 * point: `core.orderAfterRerank(candidates, [])` preserves the fused order
 * exactly, and `core.shouldAbstain([])` is false. A noop that invented scores
 * would either reorder passages for no reason or trip the abstain threshold and
 * turn "reranking is off" into "your corpus has no answer".
 */
export class NoopReranker implements Reranker {
  readonly adapter = "noop" as const;

  async rerank(): Promise<RerankResult> {
    return { scores: [] };
  }
}

/** Resolve the configured adapter name, falling back to noop (§17 rule 5). */
export function createReranker(params: {
  adapter: string | undefined;
  aiRun?: AiRun;
  llm?: LlmProvider;
  model?: string;
  listwiseModel?: string;
  cacheKeyFor?: (input: { query: string; candidateIds: readonly string[] }) => Promise<string>;
}): Reranker {
  const name = params.adapter ?? "noop";
  switch (name) {
    case "workers_ai": {
      if (!params.aiRun) {
        // The AI binding is optional in wrangler.jsonc; a missing binding with
        // `RERANKER_ADAPTER=workers_ai` is a configuration error, not a degraded
        // request. Throw at startup so the deploy fails loudly.
        throw new Error("RERANKER_ADAPTER=workers_ai requires the Workers AI binding (env.AI)");
      }
      return new WorkersAiBgeReranker(params.aiRun, params.model ?? DEFAULT_RERANK_MODEL);
    }
    case "gemini_listwise": {
      if (!params.llm) {
        throw new Error("RERANKER_ADAPTER=gemini_listwise requires an LlmProvider");
      }
      if (!params.listwiseModel) {
        throw new Error("RERANKER_ADAPTER=gemini_listwise requires a model id (MODEL_JUDGE)");
      }
      return new GeminiListwiseReranker(params.llm, {
        model: params.listwiseModel,
        cacheKeyFor: params.cacheKeyFor,
      });
    }
    case "noop":
      return new NoopReranker();
    default:
      throw new Error(`unknown RERANKER_ADAPTER: ${name}`);
  }
}
