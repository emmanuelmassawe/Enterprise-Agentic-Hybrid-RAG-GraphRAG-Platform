/**
 * Workers env bindings for the private api Worker (agent.md §5.1, §19).
 *
 * Secrets come from Wrangler secrets; tuning comes from `vars` and the
 * generated `policies.json` bundle. Missing required config fails fast at
 * startup (§17 rule 5) — see `createApiDeps`.
 */

export interface ApiEnv {
  ENVIRONMENT: "dev" | "staging" | "prod";
  LLM_TIER: "free" | "paid";
  /** Must match the gateway's (Wrangler secret). */
  GATEWAY_SIGNING_SECRET: string;

  // Neon (§6.1). WebSocket pooling — see ADR-0010 for why not the HTTP driver.
  DATABASE_URL: string;

  // R2 over the S3 API: presigned browser PUTs (§4.5 A.1, §6.3).
  R2_ACCOUNT_ID: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET: string;
  R2_PRESIGN_TTL_S?: string;

  // Gemini through Cloudflare AI Gateway (§5.2, §13.1).
  AI_GATEWAY_BASE_URL?: string;
  GEMINI_API_KEY?: string;
  EMBED_MODEL?: string;
  EMBED_DIMS?: string;
  MODEL_EXTRACT?: string;
  MODEL_SYNTH?: string;
  MODEL_ROUTER?: string;
  MODEL_JUDGE?: string;

  // Quota governor (§13.2): per-project Gemini limits, statically split.
  QUOTA_RPM?: string;
  QUOTA_TPM?: string;
  QUOTA_RPD?: string;
  INTERACTIVE_SHARE?: string;
  INGEST_SHARE?: string;

  // Retrieval adapters (§8.2, ADR-0005).
  LEXICAL_ADAPTER?: "lakebase_bm25" | "tsvector";

  // Reranking (§8.4). Model ids come from config, never from code (§13).
  RERANKER_ADAPTER?: "workers_ai" | "gemini_listwise" | "noop";
  RERANK_MODEL?: string;

  // graph-api over the Tunnel (§5.3, §5.4). BOTH credentials are required in
  // prod: the Access service token and the secret used to mint a ≤ 60 s JWT.
  GRAPH_API_URL?: string;
  INTERNAL_JWT_SECRET?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;

  // Free-tier data guard (§13.3).
  ALLOW_FREE_TIER_REAL_DATA?: string;

  /** Explicit tenant registry for daily maintenance; no privileged RLS bypass. */
  MAINTENANCE_TENANT_IDS?: string;

  // Bindings.
  /** Workers KV: query-embedding + retrieval-id caches (§8.5). */
  CACHE?: KVNamespace;
  /** Queue producers (§4.6). */
  EVENTS_QUEUE?: Queue;
  WEBHOOKS_QUEUE?: Queue;
  INGEST_JOBS_QUEUE?: Queue;
  /** Ingestion Workflow (§4.5 A.4). */
  INGESTION_WORKFLOW?: Workflow;
  /** Workers AI binding: the BGE reranker (§3.4, §8.4). */
  AI?: Ai;
}

/** Numeric env with a default, failing fast on garbage (§17 rule 5). */
export function num(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`invalid numeric env ${name}`);
  return n;
}

export function bool(value: string | undefined): boolean {
  return value === "true" || value === "1";
}
