import { z } from "zod";

/**
 * Typed environment schema (agent.md §19, §17 rule 5: "Fail fast on config.
 * Validate env … at startup; refuse to boot on missing/invalid config").
 * Every variable from §19 is declared here; `.env.example` mirrors this list.
 * Secrets are never logged (agent.md §0.1 rule 5).
 */

const EnvSchema = z.object({
  ENVIRONMENT: z.enum(["dev", "staging", "prod"]).default("dev"),
  LLM_TIER: z.enum(["free", "paid"]).default("free"),

  AI_GATEWAY_BASE_URL: z.string().url().optional(),
  GEMINI_API_KEY: z.string().min(1).optional(),
  MODEL_ROUTER: z.string().min(1).optional(),
  MODEL_SYNTH: z.string().min(1).optional(),
  MODEL_EXTRACT: z.string().min(1).optional(),
  MODEL_JUDGE: z.string().min(1).optional(),
  EMBED_MODEL: z.string().min(1).optional(),
  EMBED_DIMS: z.coerce.number().int().positive().default(768),

  LEXICAL_ADAPTER: z.enum(["lakebase_bm25", "tsvector"]).default("tsvector"),
  RERANKER_ADAPTER: z.enum(["workers_ai", "gemini", "noop"]).default("noop"),
  RERANK_TIMEOUT_MS: z.coerce.number().int().positive().default(300),

  DATABASE_URL: z.string().min(1).optional(),
  R2_ACCOUNT_ID: z.string().min(1).optional(),
  R2_ACCESS_KEY_ID: z.string().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  R2_BUCKET: z.string().min(1).optional(),
  RESEND_API_KEY: z.string().min(1).optional(),
  RESEND_WEBHOOK_SECRET: z.string().min(1).optional(),

  CLERK_PUBLISHABLE_KEY: z.string().min(1).optional(),
  CLERK_SECRET_KEY: z.string().min(1).optional(),
  CLERK_JWKS_URL: z.string().url().optional(),
  CLERK_ISSUER: z.string().url().optional(),

  GRAPH_SERVICE_URL: z.string().url().optional(),
  CF_ACCESS_CLIENT_ID: z.string().min(1).optional(),
  CF_ACCESS_CLIENT_SECRET: z.string().min(1).optional(),
  INTERNAL_JWT_SECRET: z.string().min(16).optional(),
  INTERNAL_JWT_AUDIENCE: z.string().min(1).default("graph-api"),
  INTERNAL_JWT_TTL_S: z.coerce.number().int().positive().default(60),

  BUDGET_DAILY_MICRO_USD: z.coerce.number().int().nonnegative().default(1_000_000),
  BUDGET_MONTHLY_MICRO_USD: z.coerce.number().int().nonnegative().default(20_000_000),

  CORS_ALLOWED_ORIGINS: z
    .string()
    .default("http://localhost:5173")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  CORS_PREVIEW_ORIGIN_REGEX: z.string().min(1).optional(),

  CF_ACCOUNT_ID: z.string().min(1).optional(),
  QUEUE_API_TOKEN: z.string().min(1).optional(),
  QUEUE_INGEST_ID: z.string().min(1).optional(),
  QUEUE_POLL_IDLE_MS: z.coerce.number().int().positive().default(15_000),
  QUEUE_VISIBILITY_TIMEOUT_S: z.coerce.number().int().positive().default(1800),
});

export type Env = z.infer<typeof EnvSchema>;

/**
 * Parse + validate env. Throws a ConfigError listing missing/invalid keys
 * (names only, never values) so boot fails fast with an actionable message.
 */
export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`invalid configuration: ${issues.join("; ")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = EnvSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map(
      (i) => `${i.path.join(".") || "(root)"}: ${i.message}`,
    );
    throw new ConfigError(issues);
  }
  const env = result.data;

  // Free-tier data guard (agent.md §13.3): no real customer data on the
  // free Gemini tier. Enforced in code, not just documented.
  if (env.ENVIRONMENT === "prod" && env.LLM_TIER === "free") {
    const allow = raw.ALLOW_FREE_TIER_REAL_DATA === "true";
    if (!allow) {
      throw new ConfigError([
        "ENVIRONMENT=prod with LLM_TIER=free is blocked (agent.md §13.3); " +
          "set LLM_TIER=paid, or ALLOW_FREE_TIER_REAL_DATA=true (owner-only, logged)",
      ]);
    }
  }

  // CORS safety (agent.md §4.7): wildcard origins are never allowed.
  for (const origin of env.CORS_ALLOWED_ORIGINS) {
    if (origin === "*") {
      throw new ConfigError(["CORS_ALLOWED_ORIGINS must not contain '*'"]);
    }
    if (env.ENVIRONMENT === "prod" && origin.startsWith("http://")) {
      throw new ConfigError([
        `CORS_ALLOWED_ORIGINS must use https in prod (got ${origin})`,
      ]);
    }
  }

  return env;
}

export function loadEnv(): Env {
  return parseEnv(process.env as Record<string, string | undefined>);
}
