import {
  aclFingerprint,
  clampQuery,
  filtersFingerprint,
  fuseRankings,
  normalizeQuery,
  principalKeys,
  queryEmbeddingKey,
  recordDegraded,
  retrievalIdsKey,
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
  LexicalIndex,
  TenantScope,
  VectorIndex,
} from "../../ports/index.js";
import type { RequestMeter } from "../metering/meter.js";

/**
 * Use case: hybrid retrieval (§8.1) — `/v1/search`, no LLM.
 *
 * Pipeline: normalize → (embed ‖ route) → vector ‖ BM25 ‖ graph → RRF →
 * ACL-filtered hydration → response. Rerank and the graph channel arrive in
 * Phase 2; a missing channel is recorded in `degraded[]`, never hidden.
 *
 * Caches (§8.5) hold ids/scores and embeddings only. Hydration ALWAYS runs
 * against the database with the caller's ACL, so a cached id-list can never
 * expose a document the caller lost access to.
 */

export interface SearchDeps {
  vector: VectorIndex;
  lexical: LexicalIndex;
  hydrator: ChunkHydrator;
  documents: DocumentStore;
  embeddings: EmbeddingProvider;
  cache: CacheStore;
  policy: RetrievalPolicy;
  meter: RequestMeter;
  now?: () => number;
}

/** Cached retrieval result: ids + scores + channels. Never text (§4.4 rule 5). */
interface CachedRetrieval {
  ids: Array<{ id: string; score: number; channels: string[]; contentHash?: string }>;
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

export async function search(
  deps: SearchDeps,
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
  const route: RetrievalRoute = request.route === "auto" ? "lookup" : request.route;

  const filters = {
    principalKeys: keys,
    documentIds: request.filters?.documentIds,
    includeQuarantined: request.filters?.includeQuarantined ?? false,
  };

  const aclFp = await aclFingerprint({ userId: scope.userId, roles: scope.roles });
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

  if (cached && cached.corpusVersion === corpusVersion && cached.route === route) {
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
          await deps.cache.putJson(embeddingKey, vector, policy.cache.queryEmbeddingTtlS);
        }
      }
    }
    embedMs = Math.max(0, Math.round(now() - embedStart));

    // ── 3. Channels in parallel (§8.1) ────────────────────────────────────
    const fuseStart = now();
    const vectorPromise = vector
      ? runChannel("vector", policy.timeouts.vectorMs, now, () =>
          deps.vector.search({ embedding: vector as number[], k: policy.vectorK, ...filters }),
        )
      : Promise.resolve<ChannelOutcome>({ hits: [], ms: 0, degraded: true });

    const bm25Promise = runChannel("bm25", policy.timeouts.bm25Ms, now, () =>
      deps.lexical.search({ query: normalized, k: policy.bm25K, ...filters }),
    );

    const [vectorOutcome, bm25Outcome] = await Promise.all([vectorPromise, bm25Promise]);
    vectorMs = vectorOutcome.ms;
    bm25Ms = bm25Outcome.ms;

    // Graph channel: Phase 2 (§8.1). If the route wants it, say so explicitly.
    const graphWeight = policy.routeWeights[route]?.graph ?? 0;
    if (graphWeight > 0) degraded = recordDegraded(degraded, "graph");

    // ── 4. RRF fusion (§8.3) ──────────────────────────────────────────────
    const fusedHits = fuseRankings(
      { vector: vectorOutcome.hits, bm25: bm25Outcome.hits },
      {
        k: policy.rrfK,
        topN: policy.fusionTopN,
        weights: {
          vector: policy.routeWeights[route]?.vector ?? 1,
          bm25: policy.routeWeights[route]?.bm25 ?? 1,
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
  const hydrateStart = now();
  const hydrated = await deps.hydrator.hydrate({
    hits: fused.map((h) => ({ id: h.id, score: h.score, channels: h.channels })),
    principalKeys: keys,
    includeQuarantined: filters.includeQuarantined,
    snippetChars: policy.cache.snippetChars,
  });
  const hydrateMs = Math.max(0, Math.round(now() - hydrateStart));

  const hits: SearchHit[] = hydrated.slice(0, request.topK).map((c) => ({
    chunkId: c.chunkId,
    documentId: c.documentId,
    documentTitle: c.documentTitle,
    versionId: c.versionId,
    ordinal: c.ordinal,
    score: c.score,
    channels: c.channels as SearchHit["channels"],
    ...(request.includeSnippets ? { snippet: c.text } : {}),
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
    timings: {
      totalMs: Math.max(0, Math.round(now() - startedAt)),
      embedMs,
      vectorMs,
      bm25Ms,
      fuseMs,
      hydrateMs,
    },
  };
}

/** Normalization re-exported so routes and evals hash queries identically. */
export { normalizeQuery };
