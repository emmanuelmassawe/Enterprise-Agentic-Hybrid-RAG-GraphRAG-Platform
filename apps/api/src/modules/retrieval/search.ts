import {
  aclFingerprint,
  clampQuery,
  filtersFingerprint,
  fuseRankings,
  guardedCall,
  mmrSelect,
  normalizeQuery,
  orderAfterRerank,
  principalKeys,
  queryEmbeddingKey,
  recordDegraded,
  rerankView,
  retrievalIdsKey,
  shouldAbstain,
  tokenOverlapSimilarity,
  type CircuitBreaker,
  type ScoredId,
} from "@platform/core";
import type { RetrievalPolicy } from "@platform/config";
import type {
  DegradedStep,
  RetrievalRoute,
  SearchHit,
  SearchRequest,
  SearchResponse,
} from "@platform/contracts";
import { withTimeout } from "../../lib/timeout.js";
import type {
  CacheStore,
  ChunkHydrator,
  DocumentStore,
  EmbeddingProvider,
  EntityLinker,
  GraphIndex,
  GraphRetrievalResult,
  GraphTemplate,
  HydratedChunk,
  LexicalIndex,
  Reranker,
  TenantScope,
  VectorIndex,
} from "../../ports/index.js";
import type { MeteredCall, RequestMeter } from "../metering/meter.js";

/**
 * Use case: hybrid retrieval (§8.1) — `/v1/search`, no LLM.
 *
 * Pipeline (§8.1): normalize → (embed ‖ route) → vector ‖ BM25 ‖ graph → RRF →
 * ACL-filtered hydration of the rerank VIEWS → rerank → MMR → response.
 *
 * Every optional stage degrades instead of failing, and every degradation is
 * recorded in `degraded[]` — never hidden (§15.3). Two stages are new in Phase 2
 * and both run under a timeout AND a circuit breaker (§15.2 rule 8): the graph
 * channel (400 ms, dropped wholesale) and rerank (300 ms, falls back to RRF
 * order).
 *
 * Caches (§8.5) hold ids/scores and embeddings only. Hydration ALWAYS runs
 * against the database with the caller's ACL, so a cached id-list can never
 * expose a document the caller lost access to.
 */

export interface SearchDeps<
  TMeter extends { record: (call: MeteredCall) => unknown } = RequestMeter,
> {
  vector: VectorIndex;
  lexical: LexicalIndex;
  hydrator: ChunkHydrator;
  documents: DocumentStore;
  embeddings: EmbeddingProvider;
  cache: CacheStore;
  policy: RetrievalPolicy;
  meter: TMeter;
  now?: () => number;

  /**
   * Phase 2 stages. All optional, and deliberately so: a deployment without a
   * reranker or without graph-api still serves search, because both are rungs on
   * the §15.3 ladder rather than requirements. What is NOT optional is that a
   * route which asked for the graph channel and could not get it says so in
   * `degraded[]`.
   */
  reranker?: Reranker;
  entityLinker?: EntityLinker;
  graph?: GraphIndex;
  /**
   * Per-process breaker state, injected rather than constructed here: a breaker
   * only works if it is shared across the requests in one isolate, and a use case
   * must not own cross-request state it cannot see (§15.2 rule 8).
   */
  graphBreaker?: CircuitBreaker;
  rerankBreaker?: CircuitBreaker;
}

/** Cached retrieval result: ids + scores + channels. Never text (§4.4 rule 5). */
interface CachedRetrieval {
  ids: Array<{
    id: string;
    score: number;
    channels: string[];
    contentHash?: string;
  }>;
  route: RetrievalRoute;
  corpusVersion: number;
}

interface ChannelOutcome {
  hits: ScoredId[];
  ms: number;
  degraded: boolean;
}

async function runChannel(
  name: "vector" | "bm25",
  timeoutMs: number,
  now: () => number,
  fn: () => Promise<ScoredId[]>,
): Promise<ChannelOutcome> {
  const started = now();
  const result = await withTimeout(fn(), timeoutMs);
  const ms = Math.max(0, Math.round(now() - started));
  if (result.ok) return { hits: result.value, ms, degraded: false };
  return { hits: [], ms, degraded: true };
}

const FAILED_CHANNEL: ChannelOutcome = { hits: [], ms: 0, degraded: true };

/** Unwrap an `allSettled` result, substituting an explicit failed channel. */
function settled<T>(result: PromiseSettledResult<T>, fallback: T): T {
  return result.status === "fulfilled" ? result.value : fallback;
}

interface GraphOutcome extends ChannelOutcome {
  /** False when the route did not ask for the channel at all (§8.7). */
  attempted: boolean;
}

/**
 * §8.1's graph template per route. A closed catalog — the route picks one of four
 * fixed parameterized queries and nothing else is ever sent to Neo4j (§12.3
 * rule 3: no LLM-generated Cypher).
 *
 * `relational` gets `paths` because multi-hop traversal is the entire reason the
 * route exists (§21 Phase 2: "multi-hop cases improve with graph"); a
 * one-hop `neighborhood` would return what the vector channel already found.
 */
function graphTemplateFor(route: RetrievalRoute): GraphTemplate {
  return route === "relational" ? "paths" : "neighborhood";
}

/**
 * The graph leg: entity linking in Neon, then one graph-api call, both inside the
 * SAME 400 ms budget (§8.1's hard timeout is on the channel, not on each hop) and
 * behind a circuit breaker (§15.2 rule 8) so a dead Neo4j costs nothing after the
 * first few requests instead of 400 ms on every one.
 *
 * Entity linking finding nothing is NOT a degradation — a query with no known
 * entities simply has no neighbourhood to expand. Recording that as `degraded`
 * would make the field meaningless, since it is the common case.
 */
async function runGraphChannel(params: {
  linker: EntityLinker | undefined;
  graph: GraphIndex | undefined;
  breaker: CircuitBreaker | undefined;
  query: string;
  embedding: number[] | null;
  route: RetrievalRoute;
  requestId: string;
  policy: RetrievalPolicy;
  now: () => number;
}): Promise<GraphOutcome> {
  const { linker, graph, breaker, policy, now } = params;

  // The route asked for a channel this deployment cannot serve. That IS a
  // degradation and must be recorded (§15.3), never hidden behind an empty list.
  if (!linker || !graph)
    return { hits: [], ms: 0, degraded: true, attempted: true };

  const started = now();
  const attempt = async (): Promise<ScoredId[]> => {
    const linked = await linker.link({
      query: params.query,
      ...(params.embedding ? { embedding: params.embedding } : {}),
      k: policy.entityLinkK,
    });
    if (linked.length === 0) return [];
    const result: GraphRetrievalResult = await graph.retrieve({
      entityIds: linked.map((e) => e.id),
      template: graphTemplateFor(params.route),
      hops: policy.graphHops,
      k: policy.graphK,
      requestId: params.requestId,
    });
    return result.hits;
  };

  if (!breaker) {
    // No shared breaker state available: still bounded by the timeout, just
    // without the cool-down window.
    const result = await withTimeout(attempt(), policy.timeouts.graphMs);
    const ms = Math.max(0, Math.round(now() - started));
    return result.ok
      ? { hits: result.value, ms, degraded: false, attempted: true }
      : { hits: [], ms, degraded: true, attempted: true };
  }

  const outcome = await guardedCall({
    breaker,
    timeoutMs: policy.timeouts.graphMs,
    now,
    fn: attempt,
    withTimeout,
  });
  if (outcome.kind === "ok") {
    return {
      hits: outcome.value,
      ms: outcome.ms,
      degraded: false,
      attempted: true,
    };
  }
  // `skipped` (breaker open) and `failed` (timeout/error) both drop the channel;
  // the difference is recorded in the breaker's own counters for §15.5 dashboards.
  return { hits: [], ms: outcome.ms, degraded: true, attempted: true };
}

/**
 * §8.4: rerank the fused candidates, then MMR for diversity, then cut to top_k.
 *
 * Three ways this can decline to reorder, and they are deliberately different:
 *
 *   * no reranker configured, or a single candidate → nothing to do. NOT a
 *     degradation: a deployment running the noop reranker is configured that way.
 *   * the reranker returned no scores (noop, or an answer it could not parse) →
 *     keep the RRF order. Also not a degradation: `orderAfterRerank` with no
 *     scores reproduces the fused order exactly, which is §15.3 step 2 by
 *     construction.
 *   * the call timed out, threw, or the breaker refused it → DEGRADED, recorded
 *     as `"rerank"`. This is the case §15.3 exists for, and the reason the
 *     response still returns results rather than an error.
 *
 * MMR is fed RANK-derived relevance, not the raw scores. `orderAfterRerank` has
 * already merged the rerank score with the RRF tiebreaker, and those two scales
 * are not comparable — a sigmoid in [0,1] against an RRF mass of roughly 1/60.
 * Passing positions keeps the diversity term from overriding relevance purely
 * because of a units mismatch.
 */
async function rerankAndDiversify(params: {
  hydrated: readonly HydratedChunk[];
  reranker: Reranker | undefined;
  breaker: CircuitBreaker | undefined;
  query: string;
  topK: number;
  policy: RetrievalPolicy;
  meter: { record: (call: MeteredCall) => unknown };
  requestId: string;
  now: () => number;
}): Promise<RerankOutcome> {
  const { hydrated, reranker, breaker, policy, now } = params;
  const asList = [...hydrated];
  // No reranker configured (or one candidate, where no ordering exists to
  // improve): serve the fused order cut to top_k, unchanged.
  if (!reranker || asList.length <= 1) {
    return {
      ranked: asList.slice(0, params.topK).map(withRrfScore),
      degraded: false,
    };
  }

  // The rerank view: section_path + the first N tokens, because cross-encoders
  // cap near 512 tokens per pair (§3.4) while a chunk runs to 800 (§7.2).
  const views = asList.map((c) => ({
    id: c.chunkId,
    text: rerankView({
      sectionPath: c.sectionPath,
      text: c.text,
      maxTokens: policy.rerankViewTokens,
    }),
  }));
  const viewById = new Map(views.map((v) => [v.id, v.text]));

  const started = now();
  const call = () =>
    reranker.rerank({
      query: params.query,
      candidates: views,
      topK: policy.rerankTopK,
      timeoutMs: policy.timeouts.rerankMs,
    });

  const outcome = breaker
    ? await guardedCall({
        breaker,
        timeoutMs: policy.timeouts.rerankMs,
        now,
        fn: call,
        withTimeout,
      })
    : await withTimeout(call(), policy.timeouts.rerankMs).then((r) =>
        r.ok
          ? ({
              kind: "ok",
              value: r.value,
              ms: Math.max(0, Math.round(now() - started)),
            } as const)
          : ({
              kind: "failed",
              ms: Math.max(0, Math.round(now() - started)),
            } as const),
      );
  const rerankMs = Math.max(0, Math.round(now() - started));

  if (outcome.kind !== "ok") {
    // Timed out, threw, or the breaker refused it: keep the fused order and say
    // so (§15.3 step 2). The search still answers. `abstainSignal` stays absent
    // — core.shouldAbstain refuses to abstain without scores, and so do we.
    return {
      ranked: asList.slice(0, params.topK).map(withRrfScore),
      rerankMs,
      degraded: true,
    };
  }

  const { scores, usage } = outcome.value;
  if (usage) {
    // §14.3: a rerank is a paid call, including when the model answered with
    // something unusable — the tokens were bought either way.
    params.meter.record({
      kind: "rerank",
      provider: usage.provider,
      model: usage.model,
      inputTokens: usage.inputTokens,
      subjectId: params.requestId,
      meta: {
        adapter: reranker.adapter,
        candidates: views.length,
        scored: scores.length,
        cached: usage.cached ?? false,
      },
    });
  }
  if (scores.length === 0) {
    // The noop reranker, or a model answer that could not be parsed into ranks.
    // `orderAfterRerank([])` reproduces the fused order, so this is §15.3 step 2
    // reached by configuration rather than by failure — not degraded.
    return {
      ranked: asList.slice(0, params.topK).map(withRrfScore),
      rerankMs,
      degraded: false,
    };
  }

  const ordered = orderAfterRerank(
    asList.map((c) => ({
      id: c.chunkId,
      rrfScore: c.score,
      contentHash: c.contentHash,
    })),
    scores,
  );

  const n = ordered.length;
  const relevanceById = new Map(ordered.map((o, i) => [o.id, (n - i) / n]));
  const diverse = mmrSelect({
    candidates: ordered,
    key: (o) => o.id,
    relevance: (o) => relevanceById.get(o.id) ?? 0,
    // Free signal: the rerank views are already in memory, whereas cosine over
    // chunk embeddings would cost another read on the hot path (§15.2).
    similarity: (a, b) =>
      tokenOverlapSimilarity(
        viewById.get(a.id) ?? "",
        viewById.get(b.id) ?? "",
      ),
    lambda: policy.mmrLambda,
    k: params.topK,
  });

  const byId = new Map(asList.map((c) => [c.chunkId, c]));
  const byScore = new Map(ordered.map((o) => [o.id, o.score]));
  const ranked: RankedChunk[] = [];
  for (const o of diverse) {
    const chunk = byId.get(o.id);
    if (!chunk) continue;
    ranked.push({
      chunk,
      // The score that produced THIS order: the rerank score when the model
      // scored the chunk, the RRF mass when it did not (`orderAfterRerank` keeps
      // unscored candidates after the scored ones). Reporting the RRF score for
      // a reranked list would make the response contradict its own ordering.
      score: byScore.get(o.id) ?? chunk.score,
    });
  }

  // §8.4 step 4. Measured against the same τ_min for every adapter, which is why
  // the adapters all normalize onto [0,1] before returning (sigmoid for BGE
  // logits, rank-derived for listwise). Re-calibrate τ_min per adapter (§8.4:
  // "calibrated on evals") — the ordinal listwise scores are NOT comparable to
  // BGE logits, only to the threshold they are tuned against.
  const abstainSignal = shouldAbstain(scores, policy.earlyAbstainScore);
  return { ranked, rerankMs, degraded: false, abstainSignal };
}

/** A hydrated chunk paired with the score that ranked it (§8.4). */
interface RankedChunk {
  chunk: HydratedChunk;
  score: number;
}

interface RerankOutcome {
  ranked: RankedChunk[];
  /** Absent when no reranker ran — see `SearchTimings.rerankMs`. */
  rerankMs?: number;
  degraded: boolean;
  /** Absent when there were no rerank scores to measure against τ_min. */
  abstainSignal?: boolean;
}

/** Unreranked results keep their fused RRF score: it is what ordered them. */
function withRrfScore(chunk: HydratedChunk): RankedChunk {
  return { chunk, score: chunk.score };
}

export async function search(
  deps: SearchDeps<{ record: (call: MeteredCall) => unknown }>,
  scope: TenantScope,
  request: SearchRequest,
): Promise<SearchResponse> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const policy = deps.policy;
  const keys = principalKeys({ userId: scope.userId, roles: scope.roles });
  let degraded: DegradedStep[] = [];

  const normalized = clampQuery(request.query);
  const corpusVersion = await deps.documents.corpusVersion();

  // `chitchat` retrieves nothing by design (§8.7: no channels).
  if (request.route === "chitchat") {
    return {
      hits: [],
      route: "chitchat",
      degraded,
      corpusVersion,
      cacheHit: false,
      candidateCount: 0,
      timings: {
        totalMs: Math.max(0, Math.round(now() - startedAt)),
        embedMs: 0,
        vectorMs: 0,
        bm25Ms: 0,
        fuseMs: 0,
        hydrateMs: 0,
      },
    };
  }

  // Phase 1 routing (§8.7): the LLM classifier lands in Phase 3, so `auto`
  // resolves to `lookup` — the spec's documented default under uncertainty.
  const route: RetrievalRoute =
    request.route === "auto" ? "lookup" : request.route;

  const filters = {
    principalKeys: keys,
    documentIds: request.filters?.documentIds,
    includeQuarantined: request.filters?.includeQuarantined ?? false,
  };

  const aclFp = await aclFingerprint({
    userId: scope.userId,
    roles: scope.roles,
  });
  const idsKey = await retrievalIdsKey({
    tenantId: scope.tenantId,
    aclFingerprint: aclFp,
    corpusVersion,
    route,
    // A cached id-list must never be served to a query with different filters.
    filtersFingerprint: filtersFingerprint({
      documentIds: filters.documentIds,
      includeQuarantined: filters.includeQuarantined,
    }),
    normalizedQuery: normalized,
  });

  // ── 1. Cached retrieval ids? (still hydrated through ACL below) ──────────
  const cached = await deps.cache.getJson<CachedRetrieval>(idsKey);
  let fused: CachedRetrieval["ids"] | null = null;
  let embedMs = 0;
  let vectorMs = 0;
  let bm25Ms = 0;
  let fuseMs = 0;
  /** Reported only when the graph channel was actually attempted (§8.1). */
  let graphMs: number | undefined;
  /**
   * Reported only when a reranker ran; 0 ms would be indistinguishable from
   * "never tried". Both are set once, from the rerank stage below.
   */

  if (
    cached &&
    cached.corpusVersion === corpusVersion &&
    cached.route === route
  ) {
    fused = cached.ids;
  } else {
    // ── 2. Query embedding (cached 24 h per §8.5) ─────────────────────────
    const embeddingKey = await queryEmbeddingKey({
      tenantId: scope.tenantId,
      embeddingSpace: `${deps.embeddings.space.provider}:${deps.embeddings.space.model}:${deps.embeddings.space.dims}`,
      normalizedQuery: normalized,
    });
    const embedStart = now();
    const cachedVector = await deps.cache.getJson<number[]>(embeddingKey);
    let vector: number[] | null = cachedVector;

    if (cachedVector) {
      // A cache hit still costs nothing but must be counted (§14.3 `cached`).
      deps.meter.record({
        kind: "embedding",
        provider: deps.embeddings.space.provider,
        model: deps.embeddings.space.model,
        cached: true,
        subjectId: scope.requestId,
        meta: { task: "RETRIEVAL_QUERY", cached: true },
      });
    } else {
      const embedResult = await withTimeout(
        deps.embeddings.embed([normalized], "RETRIEVAL_QUERY"),
        policy.timeouts.embedMs,
      );
      if (!embedResult.ok) {
        // No embedding → no vector channel. BM25 still runs (§15.3 ladder).
        degraded = recordDegraded(degraded, "reduced_context");
      } else {
        vector = embedResult.value.vectors[0] ?? null;
        deps.meter.record({
          kind: "embedding",
          provider: embedResult.value.usage.provider,
          model: embedResult.value.usage.model,
          inputTokens: embedResult.value.usage.tokens,
          units: normalized.length / 1000,
          subjectId: scope.requestId,
          meta: { task: "RETRIEVAL_QUERY", cached: false },
        });
        if (vector) {
          await deps.cache.putJson(
            embeddingKey,
            vector,
            policy.cache.queryEmbeddingTtlS,
          );
        }
      }
    }
    embedMs = Math.max(0, Math.round(now() - embedStart));

    // ── 3. Channels in parallel (§8.1) ────────────────────────────────────
    const fuseStart = now();
    const vectorPromise = vector
      ? runChannel("vector", policy.timeouts.vectorMs, now, () =>
          deps.vector.search({
            embedding: vector as number[],
            k: policy.vectorK,
            ...filters,
          }),
        )
      : Promise.resolve<ChannelOutcome>({ hits: [], ms: 0, degraded: true });

    const bm25Promise = runChannel("bm25", policy.timeouts.bm25Ms, now, () =>
      deps.lexical.search({ query: normalized, k: policy.bm25K, ...filters }),
    );

    // Graph: relational/multi-hop routes only (§8.1). A route that gives the
    // channel weight 0 does not attempt it, and NOT attempting it is not a
    // degradation — that is routing working as configured (§8.7).
    const graphWeight = policy.routeWeights[route]?.graph ?? 0;
    const graphPromise =
      graphWeight > 0
        ? runGraphChannel({
            linker: deps.entityLinker,
            graph: deps.graph,
            breaker: deps.graphBreaker,
            query: normalized,
            embedding: vector,
            route,
            requestId: scope.requestId,
            policy,
            now,
          })
        : Promise.resolve<GraphOutcome>({
            hits: [],
            ms: 0,
            degraded: false,
            attempted: false,
          });

    // §8.1 specifies allSettled: one channel throwing must not take the others
    // down with it. Each runner is already total, but an adapter that throws
    // synchronously would still reject, and a rejected graph leg must read as
    // "graph dropped", not as a 500.
    const [vectorSettled, bm25Settled, graphSettled] = await Promise.allSettled(
      [vectorPromise, bm25Promise, graphPromise],
    );
    const vectorOutcome = settled(vectorSettled, FAILED_CHANNEL);
    const bm25Outcome = settled(bm25Settled, FAILED_CHANNEL);
    // A graph leg that REJECTED was attempted, so it is reported as degraded
    // rather than silently absent.
    const graphOutcome = settled(graphSettled, {
      ...FAILED_CHANNEL,
      attempted: true,
    });
    vectorMs = vectorOutcome.ms;
    bm25Ms = bm25Outcome.ms;
    if (graphOutcome.attempted) {
      graphMs = graphOutcome.ms;
      if (graphOutcome.degraded) degraded = recordDegraded(degraded, "graph");
    }

    // ── 4. RRF fusion (§8.3) ──────────────────────────────────────────────
    const fusedHits = fuseRankings(
      {
        vector: vectorOutcome.hits,
        bm25: bm25Outcome.hits,
        // A dropped graph leg simply stops contributing mass (§8.3); the fusion
        // is unchanged apart from the missing channel.
        graph: graphOutcome.hits,
      },
      {
        k: policy.rrfK,
        topN: policy.fusionTopN,
        weights: {
          vector: policy.routeWeights[route]?.vector ?? 1,
          bm25: policy.routeWeights[route]?.bm25 ?? 1,
          graph: graphWeight,
        },
      },
    );
    fuseMs = Math.max(0, Math.round(now() - fuseStart));
    fused = fusedHits.map((h) => ({
      id: h.id,
      score: h.score,
      channels: h.channels,
      contentHash: h.contentHash,
    }));

    // Both channels empty *and* both degraded → nothing to serve (§15.3 step 6).
    if (fused.length === 0 && vectorOutcome.degraded && bm25Outcome.degraded) {
      degraded = recordDegraded(degraded, "retrieval_only");
    }

    await deps.cache.putJson(
      idsKey,
      { ids: fused, route, corpusVersion } satisfies CachedRetrieval,
      policy.cache.retrievalIdsTtlS,
    );
  }

  // ── 5. ACL-filtered hydration (§8.6: the single enforcement point) ──────
  // §8.4 hydrates the rerank VIEW (section_path + ≤ 400 tokens) for all N
  // candidates, while the reply only needs the short snippet. Projecting wide
  // once and slicing for the response keeps this to ONE round trip on the hot
  // path (§15.2); the Phase 3 agent, which needs true full text, re-hydrates
  // only the final top_k instead of widening every candidate.
  const projectChars = deps.reranker
    ? Math.max(policy.cache.snippetChars, policy.rerankViewTokens * 4)
    : policy.cache.snippetChars;
  const hydrateStart = now();
  const hydrated = await deps.hydrator.hydrate({
    hits: fused.map((h) => ({
      id: h.id,
      score: h.score,
      channels: h.channels,
    })),
    principalKeys: keys,
    includeQuarantined: filters.includeQuarantined,
    snippetChars: policy.cache.snippetChars,
    textChars: projectChars,
  });
  const hydrateMs = Math.max(0, Math.round(now() - hydrateStart));

  // ── 6. Rerank → MMR → top_k (§8.4) ──────────────────────────────────────
  const reranked = await rerankAndDiversify({
    hydrated,
    reranker: deps.reranker,
    breaker: deps.rerankBreaker,
    query: normalized,
    topK: request.topK,
    policy,
    meter: deps.meter,
    requestId: scope.requestId,
    now,
  });
  if (reranked.degraded) degraded = recordDegraded(degraded, "rerank");
  const rerankMs = reranked.rerankMs;
  const abstainSignal = reranked.abstainSignal;

  const hits: SearchHit[] = reranked.ranked.map(({ chunk: c, score }) => ({
    chunkId: c.chunkId,
    documentId: c.documentId,
    documentTitle: c.documentTitle,
    versionId: c.versionId,
    ordinal: c.ordinal,
    score,
    channels: c.channels as SearchHit["channels"],
    // Hydration projected the wide rerank view; the reply carries only the
    // snippet the contract allows (§8.5: snippetChars).
    ...(request.includeSnippets
      ? { snippet: c.text.slice(0, policy.cache.snippetChars) }
      : {}),
    sectionPath: c.sectionPath,
    pageStart: c.pageStart,
    pageEnd: c.pageEnd,
  }));

  return {
    hits,
    route,
    degraded,
    corpusVersion,
    cacheHit: cached !== null,
    candidateCount: fused.length,
    // §8.4's early-abstain signal. `/v1/search` performs no synthesis, so it does
    // NOT suppress the hits — it reports that the best evidence scored below
    // τ_min and lets the caller decide (the Phase 3 agent answers "insufficient
    // evidence"). Absent rather than false when no reranker ran: "we did not
    // measure" and "we measured and it was weak" are different facts.
    ...(abstainSignal !== undefined ? { abstainSignal } : {}),
    timings: {
      totalMs: Math.max(0, Math.round(now() - startedAt)),
      embedMs,
      vectorMs,
      bm25Ms,
      // Reported only when attempted: a 0 would be indistinguishable from
      // "this route does not use the graph channel" (§15.5 measures per stage).
      ...(graphMs !== undefined ? { graphMs } : {}),
      fuseMs,
      ...(rerankMs !== undefined ? { rerankMs } : {}),
      hydrateMs,
    },
  };
}

/** Normalization re-exported so routes and evals hash queries identically. */
export { normalizeQuery };
