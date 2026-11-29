/**
 * Workers env bindings for the gateway (agent.md §5.1, §19).
 * Secrets (GATEWAY_SIGNING_SECRET, CLERK_*) are set via
 * `wrangler secret put`, never in wrangler.jsonc.
 */
export interface GatewayEnv {
  ENVIRONMENT: string;
  CORS_ALLOWED_ORIGINS: string;
  CORS_PREVIEW_ORIGIN_REGEX?: string;
  GATEWAY_SIGNING_SECRET: string;
  CLERK_JWKS_URL?: string;
  CLERK_ISSUER?: string;
  /** Kill-switch KV (optional in local dev/tests). */
  FLAGS?: {
    get(key: string): Promise<string | null>;
  };
  /** Cloudflare Rate Limiting binding (optional in local dev/tests). */
  RATE_LIMITER?: {
    limit(opts: { key: string }): Promise<{ success: boolean }>;
  };
  /** Service binding to the private api Worker. */
  API: {
    fetch(req: Request): Promise<Response>;
  };
}
