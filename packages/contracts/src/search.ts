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
  /** Fused RRF score (§8.3); comparable within a response only. */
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
  timings: SearchTimingsSchema,
});
export type SearchResponse = z.infer<typeof SearchResponseSchema>;
