/**
 * Workers env bindings for the private api Worker (agent.md §5.1, §19).
 * GATEWAY_SIGNING_SECRET must match the gateway's (Wrangler secret).
 * DATABASE_URL and provider keys are added in Phase 1.
 */
export interface ApiEnv {
  ENVIRONMENT: string;
  GATEWAY_SIGNING_SECRET: string;
}
