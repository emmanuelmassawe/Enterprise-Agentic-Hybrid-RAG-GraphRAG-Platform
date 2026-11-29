/**
 * Cache-key builders (agent.md §8.5, §12.3 rule 5).
 *
 * Safety rules that are structural, not disciplinary:
 *   * every key starts with the tenant id — no shared namespace
 *   * retrieval keys embed the ACL fingerprint and corpus_version, so a
 *     permission change or an ingest/delete invalidates them
 *   * values are ids + scores only, never document text (§4.4 rule 5)
 */

import { sha256Hex } from "./normalize.js";
import type { RetrievalRoute } from "@platform/contracts";

export interface CachePrincipal {
  userId: string;
  roles: readonly string[];
}

/**
 * ACL fingerprint: any change to who the caller is or which roles they hold
 * produces a different fingerprint, so cached id-lists can never be served
 * across principals. Deliberately coarse (per-user) — correctness over hit rate.
 */
export async function aclFingerprint(principal: CachePrincipal): Promise<string> {
  const roles = [...principal.roles].sort().join(",");
  return sha256Hex(`acl|${principal.userId}|${roles}`);
}

/** Query-embedding cache key (§8.5: tenant, embedding_space, sha256(normalized_query)). */
export async function queryEmbeddingKey(params: {
  tenantId: string;
  embeddingSpace: string;
  normalizedQuery: string;
}): Promise<string> {
  const digest = await sha256Hex(params.normalizedQuery);
  return `emb|${params.tenantId}|${params.embeddingSpace}|${digest}`;
}

/**
 * Filter fingerprint for the retrieval-ids key.
 *
 * §8.5 lists tenant/ACL/corpus_version/route/query, but `filters` change the
 * candidate set too: a cached unfiltered id-list must never be served to a
 * `documentIds`-scoped or `includeQuarantined` query. Required, not optional —
 * forgetting it would silently widen or narrow results (§17 rule 3).
 */
export function filtersFingerprint(filters: {
  documentIds?: readonly string[];
  includeQuarantined?: boolean;
} = {}): string {
  const ids = [...(filters.documentIds ?? [])].sort().join(",");
  return `${ids || "-"}|${filters.includeQuarantined ? "q1" : "q0"}`;
}

/** Retrieval-ids cache key (§8.5: tenant, acl, corpus_version, route, filters, sha256(query)). */
export async function retrievalIdsKey(params: {
  tenantId: string;
  aclFingerprint: string;
  corpusVersion: number | bigint;
  route: RetrievalRoute;
  filtersFingerprint: string;
  normalizedQuery: string;
}): Promise<string> {
  const digest = await sha256Hex(params.normalizedQuery);
  return `rid|${params.tenantId}|${params.aclFingerprint}|${params.corpusVersion}|${params.route}|${params.filtersFingerprint}|${digest}`;
}

/** Deterministic-LLM-step cache key (§8.5: tenant, model, prompt_version, sha256(input)). */
export async function llmStepKey(params: {
  tenantId: string;
  model: string;
  promptVersion: string;
  normalizedInput: string;
}): Promise<string> {
  const digest = await sha256Hex(params.normalizedInput);
  return `llm|${params.tenantId}|${params.model}|${params.promptVersion}|${digest}`;
}

/** Embedding-reuse key for ingestion (§7.2 stage 5: cache by content_hash + space). */
export function embeddingReuseKey(params: {
  tenantId: string;
  embeddingSpace: string;
  contentHash: string;
}): string {
  return `embdoc|${params.tenantId}|${params.embeddingSpace}|${params.contentHash}`;
}
