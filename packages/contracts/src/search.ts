import { z } from "zod";
import { DEGRADED_STEPS, RETRIEVAL_ROUTES } from "./enums.js";
import { UuidSchema } from "./schemas.js";

/**
 * `/v1/search` — retrieval only, no LLM (agent.md §11, §8).
 *
 * Contract guarantees that matter for tenancy (§12.3):
 *   * the tenant is NEVER taken from the request body — it comes from the
 *     gateway-verified identity
 *   * `degraded[]` tells the client which channels were dropped, so a
 *     silent quality regression is impossible
 */

export const SearchRequestSchema = z.object({
  query: z.string().min(1).max(1000),
  topK: z.number().int().min(1).max(20).default(8),
  /** `auto` lets the router decide; Phase 1 routes to `lookup` (§8.7 default). */
  route: z.enum([...RETRIEVAL_ROUTES, "auto"]).default("auto"),
  filters: z
    .object({
      documentIds: z.array(UuidSchema).max(100).optional(),
      includeQuarantined: z.boolean().default(false),
    })
    .optional(),
  includeSnippets: z.boolean().default(true),
});
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const SearchHitSchema = z.object({
  chunkId: UuidSchema,
  documentId: UuidSchema,
  documentTitle: z.string(),
  versionId: UuidSchema,
  ordinal: z.number().int().nonnegative(),
  /**
   * The score that ranked this hit: the rerank score when a reranker scored it
   * (§8.4), otherwise the fused RRF mass (§8.3). Comparable within a response
   * only — never across adapters, and never against `earlyAbstainScore` unless
   * it is a rerank score.
   */
  score: z.number(),
  channels: z.array(z.enum(["vector", "bm25", "graph"])).min(1),
  /** ≤ 400 chars of the chunk, ACL-verified (§8.6). Omitted when not requested. */
  snippet: z.string().max(600).optional(),
  sectionPath: z.string().nullable().optional(),
  pageStart: z.number().int().nullable().optional(),
  pageEnd: z.number().int().nullable().optional(),
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const SearchTimingsSchema = z.object({
  totalMs: z.number().int().nonnegative(),
  embedMs: z.number().int().nonnegative(),
  vectorMs: z.number().int().nonnegative(),
  bm25Ms: z.number().int().nonnegative(),
  graphMs: z.number().int().nonnegative().optional(),
  fuseMs: z.number().int().nonnegative(),
  /**
   * §8.4 rerank budget. Optional because a deployment may run the noop reranker,
   * and a reported 0 ms is indistinguishable from "not attempted" — an absent
   * field is honest, a zero is not.
   */
  rerankMs: z.number().int().nonnegative().optional(),
  hydrateMs: z.number().int().nonnegative(),
});
export type SearchTimings = z.infer<typeof SearchTimingsSchema>;

export const SearchResponseSchema = z.object({
  hits: z.array(SearchHitSchema),
  route: z.enum(RETRIEVAL_ROUTES),
  /** Channels/steps skipped per §15.3 — never silently. */
  degraded: z.array(z.enum(DEGRADED_STEPS)),
  corpusVersion: z.number().int().nonnegative(),
  cacheHit: z.boolean(),
  candidateCount: z.number().int().nonnegative(),
  /**
   * §8.4's early-abstain signal: true when the best reranked score fell below
   * `τ_min` (`earlyAbstainScore`). `/v1/search` performs no synthesis, so the
   * hits are still returned — this tells the caller (the Phase 3 agent) that
   * answering from them would be "insufficient evidence", saving an LLM call.
   *
   * Absent, not false, when no reranker produced scores: "not measured" and
   * "measured and weak" are different facts, and a default of `false` would
   * silently claim evidence is adequate whenever the noop adapter is configured.
   */
  abstainSignal: z.boolean().optional(),
  timings: SearchTimingsSchema,
});
export type SearchResponse = z.infer<typeof SearchResponseSchema>;
