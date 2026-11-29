/**
 * Reranking, diversity and context assembly (agent.md §8.4).
 *
 * Pure functions only — the cross-encoder itself lives behind the `Reranker`
 * port (§18 dependency direction: routes → modules → core → ports → adapters).
 * What belongs here is the arithmetic that decides the final ordering and how
 * much text reaches the LLM, because that is what the Phase 2 acceptance
 * criterion actually measures ("fused+rerank shows measurable nDCG gain over
 * fused-only", §21) and what the main cost lever depends on (§14.5: rerank
 * shrinks the context from 40 chunks to 8).
 *
 * §8.4 rules implemented below, in order:
 *   1. rerank score primary, RRF score as tiebreaker;
 *   2. MMR for diversity;
 *   3. context assembly under a token budget (`top_k = 8`, ≤ 6k tokens);
 *   4. early-abstain when the best reranked score is below `τ_min`.
 *
 * Scores are comparable across adapters only because the mapping to [0,1] is
 * owned HERE rather than in each adapter: §3.4 notes BGE returns unbounded
 * logits that "can be mapped to [0,1] with a sigmoid", while a listwise Gemini
 * reranker returns ranks. `earlyAbstainScore` (0.15 in policies/retrieval.yaml)
 * is calibrated against that one scale, so an adapter that invented its own
 * would silently change when the agent abstains.
 */

/** §3.4: map an unbounded reranker logit onto [0,1] so τ_min means one thing. */
export function sigmoid(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  // Numerically stable form: avoid exp() overflow on large negative inputs.
  return x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x));
}

/**
 * Approximate token count. ~4 characters per token, matching the ingestion side
 * (`services/ingest-graph`'s `hashing.estimate_tokens`) so a chunk's stored
 * `token_count` and the rerank budget agree. This is a budget heuristic, not a
 * tokenizer: it only has to be conservative enough never to overflow a context.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/** Truncate to a token budget on a character boundary (never mid-escape). */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  if (estimateTokens(text) <= maxTokens) return text;
  return text.slice(0, Math.max(0, maxTokens * 4));
}

/**
 * The "rerank view" (§8.4): `section_path` + the first ≤ 400 tokens of a chunk.
 *
 * Cross-encoders have a per-pair token cap — §3.4 records that BGE rerankers
 * typically cap near 512 tokens and that the model page states no limit, so the
 * view is what keeps a 800-token chunk (§7.2 stage 3) inside the cap. Sending
 * full text would either truncate unpredictably inside the model or error.
 *
 * The section path is prepended rather than dropped because it carries the
 * disambiguating context a cross-encoder needs ("§4.2 Termination" tells two
 * otherwise-identical "Notice period" chunks apart) and costs ~5 tokens.
 */
export function rerankView(params: {
  sectionPath?: string | null;
  text: string;
  maxTokens: number;
}): string {
  const body = truncateToTokens(params.text, params.maxTokens);
  const path = params.sectionPath?.trim();
  return path ? `${path}\n${body}` : body;
}

export interface RerankCandidate {
  id: string;
  /** RRF score from fusion (§8.3) — the tiebreaker, and the order if no rerank. */
  rrfScore: number;
  contentHash?: string;
}

export interface RerankScore {
  id: string;
  /** Already on the [0,1] scale (`sigmoid` above). Higher is better. */
  score: number;
}

export interface OrderedCandidate extends RerankCandidate {
  /** Rerank score, or null when the reranker did not score this candidate. */
  score: number | null;
  reranked: boolean;
}

/**
 * Step 1 of §8.4: rerank score primary, RRF score as tiebreaker.
 *
 * Candidates the reranker never returned are NOT discarded — they are appended
 * in RRF order after every reranked candidate. A reranker that scores only part
 * of the list (a `top_k` smaller than the candidate count, or a partial failure)
 * must degrade to the fused order for the remainder, not lose passages that the
 * vector and BM25 channels both believed in.
 *
 * Ties break on `id` so the order is reproducible: an eval run and a regression
 * gate (§16.3) comparing two orderings are meaningless if equal scores can
 * shuffle between runs.
 */
export function orderAfterRerank(
  candidates: readonly RerankCandidate[],
  scores: readonly RerankScore[],
): OrderedCandidate[] {
  const byId = new Map(scores.map((s) => [s.id, s.score]));
  const scored: OrderedCandidate[] = [];
  const unscored: OrderedCandidate[] = [];

  for (const candidate of candidates) {
    const score = byId.get(candidate.id);
    if (score === undefined) {
      unscored.push({ ...candidate, score: null, reranked: false });
    } else {
      scored.push({ ...candidate, score, reranked: true });
    }
  }

  scored.sort((a, b) => {
    const byScore = (b.score ?? 0) - (a.score ?? 0);
    if (byScore !== 0) return byScore;
    const byRrf = b.rrfScore - a.rrfScore;
    if (byRrf !== 0) return byRrf;
    return a.id.localeCompare(b.id);
  });
  unscored.sort((a, b) => b.rrfScore - a.rrfScore || a.id.localeCompare(b.id));

  return [...scored, ...unscored];
}

/**
 * Step 4 of §8.4: the early-abstain signal. If the best reranked score is below
 * `τ_min`, skip synthesis and answer "insufficient evidence" — saving an LLM
 * call (§14.5) and latency (§15.1) instead of generating an ungrounded answer
 * that §10.3 would then have to reject.
 *
 * An EMPTY score list returns false on purpose. No scores means the reranker was
 * skipped or failed, which is §15.3 step 2 (fall back to RRF order) — there is
 * no evidence signal to abstain on, and treating "reranker down" as "the corpus
 * has no answer" would turn an outage into a wrong answer about the user's
 * documents. Abstention must be a statement about evidence, not about infra.
 */
export function shouldAbstain(
  scores: readonly RerankScore[],
  tauMin: number,
): boolean {
  if (scores.length === 0) return false;
  let best = -Infinity;
  for (const s of scores) if (s.score > best) best = s.score;
  return best < tauMin;
}

/**
 * Step 2 of §8.4: Maximal Marginal Relevance.
 *
 *   MMR = argmax_{d ∉ S} [ λ · rel(d) − (1 − λ) · max_{s ∈ S} sim(d, s) ]
 *
 * λ = 1 reduces to pure relevance (no diversity); λ = 0 ignores relevance
 * entirely. Similarity is injected rather than computed here because core
 * performs no I/O (§17 rule 1) and cannot embed: the caller supplies a pairwise
 * function over whatever signal it already has — `tokenOverlapSimilarity` below
 * is free because the rerank views are already hydrated, whereas cosine over
 * chunk embeddings would need another database read on the hot path (§15.2).
 *
 * The first pick has no selected set, so `max sim` is 0 and MMR takes the
 * highest-relevance candidate — which is why MMR never reorders the top hit.
 */
export function mmrSelect<T>(params: {
  candidates: readonly T[];
  key: (item: T) => string;
  relevance: (item: T) => number;
  similarity: (a: T, b: T) => number;
  /** 1 = pure relevance, 0 = pure diversity (§8.4). */
  lambda: number;
  k: number;
}): T[] {
  const { candidates, key, relevance, similarity, lambda, k } = params;
  if (k <= 0 || candidates.length === 0) return [];

  const remaining = candidates.map((item) => ({ item, id: key(item) }));
  const selected: typeof remaining = [];
  const seen = new Set<string>();

  while (selected.length < k && remaining.length > 0) {
    let bestAt = -1;
    let bestValue = -Infinity;

    for (let i = 0; i < remaining.length; i += 1) {
      const candidate = remaining[i];
      if (!candidate) continue;
      // Duplicate ids cannot both be selected (a dedupe safety net behind
      // §8.3's content_hash dedupe).
      if (seen.has(candidate.id)) continue;

      // Seeded at 0, so a negative similarity (cosine can go below zero) is
      // clamped: a dissimilar candidate is exempted from the diversity penalty,
      // never *rewarded* for being dissimilar, which would let MMR prefer an
      // irrelevant passage over a relevant one at low λ.
      let maxSim = 0;
      for (const chosen of selected) {
        const sim = similarity(candidate.item, chosen.item);
        if (sim > maxSim) maxSim = sim;
      }
      const value = lambda * relevance(candidate.item) - (1 - lambda) * maxSim;
      // Strict > keeps the earliest input position on a tie: deterministic.
      if (value > bestValue) {
        bestValue = value;
        bestAt = i;
      }
    }

    if (bestAt < 0) break;
    const [picked] = remaining.splice(bestAt, 1);
    if (!picked) break;
    selected.push(picked);
    seen.add(picked.id);
  }

  return selected.map((s) => s.item);
}

/**
 * Jaccard similarity over lowercased word tokens — the free diversity signal.
 *
 * Deliberately coarse: MMR only needs to notice "these two rerank views are the
 * same passage wearing different clothes", which happens when a document is
 * chunked with overlap (§7.2 stage 3, 10–15%) or when the same boilerplate
 * appears in several documents. It is not a semantic similarity and is not used
 * for scoring, only for spreading the final `top_k`.
 */
export function tokenOverlapSimilarity(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  for (const token of ta) if (tb.has(token)) intersection += 1;
  const union = ta.size + tb.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function tokenize(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9]+/g);
  return new Set(matches ?? []);
}

export interface ContextItem {
  id: string;
  text: string;
  tokens: number;
}

export interface AssembledContext {
  items: ContextItem[];
  totalTokens: number;
  /** True when the budget cut candidates that would otherwise have been used. */
  truncated: boolean;
  /** Ids dropped for exceeding the budget — reported, never silent (§15.3). */
  dropped: string[];
}

/**
 * Step 3 of §8.4: context assembly under a token budget (`top_k = 8`,
 * ≤ 6 000 context tokens from policies/retrieval.yaml).
 *
 * Takes items in final order and stops at the first one that would overflow the
 * budget, recording what it dropped. Stopping rather than truncating mid-passage
 * is deliberate: a half-included chunk is a citation-precision problem (§16.3
 * measures citation precision) and the agent would cite a passage the user
 * cannot verify. §15.3 step 4 ("reduce top_k and context") is this function
 * running with a smaller budget.
 */
export function assembleContext(params: {
  ordered: readonly { id: string; text: string }[];
  maxItems: number;
  tokenBudget: number;
  /** Injectable so a real tokenizer can replace the estimate later. */
  estimate?: (text: string) => number;
}): AssembledContext {
  const estimate = params.estimate ?? estimateTokens;
  const items: ContextItem[] = [];
  const dropped: string[] = [];
  let totalTokens = 0;

  for (let i = 0; i < params.ordered.length; i += 1) {
    const candidate = params.ordered[i];
    if (!candidate) break;
    const tokens = estimate(candidate.text);
    if (items.length >= params.maxItems || totalTokens + tokens > params.tokenBudget) {
      // Everything from here on is dropped: the context is a PREFIX of the final
      // ordering, never a gap-filled subset. Skipping an over-budget passage to
      // squeeze in a later, smaller one would put a lower-ranked chunk in the
      // prompt while omitting a higher-ranked one, and citations are reported in
      // rank order (§16.3 measures citation precision).
      for (const rest of params.ordered.slice(i)) dropped.push(rest.id);
      break;
    }
    items.push({ id: candidate.id, text: candidate.text, tokens });
    totalTokens += tokens;
  }

  return { items, totalTokens, truncated: dropped.length > 0, dropped };
}
