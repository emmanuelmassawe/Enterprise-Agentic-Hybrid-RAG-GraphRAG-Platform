import { describe, expect, it } from "vitest";
import { ConfigError, parseEnv } from "./env.js";
import { findPlan, validatePolicy, type PlansPolicy } from "./policies.js";

describe("parseEnv", () => {
  it("applies defaults", () => {
    const env = parseEnv({});
    expect(env.ENVIRONMENT).toBe("dev");
    expect(env.EMBED_DIMS).toBe(768);
    expect(env.CORS_ALLOWED_ORIGINS).toEqual(["http://localhost:5173"]);
  });

  it("rejects wildcard CORS origins", () => {
    expect(() => parseEnv({ CORS_ALLOWED_ORIGINS: "*" })).toThrow(ConfigError);
  });

  it("rejects http CORS origins in prod", () => {
    expect(() =>
      parseEnv({ ENVIRONMENT: "prod", LLM_TIER: "paid", CORS_ALLOWED_ORIGINS: "http://x.example.com" }),
    ).toThrow(ConfigError);
  });

  it("blocks prod + free LLM tier (agent.md §13.3)", () => {
    expect(() => parseEnv({ ENVIRONMENT: "prod", LLM_TIER: "free" })).toThrow(
      ConfigError,
    );
    const env = parseEnv({
      ENVIRONMENT: "prod",
      LLM_TIER: "free",
      ALLOW_FREE_TIER_REAL_DATA: "true",
      CORS_ALLOWED_ORIGINS: "https://app.example.com",
    });
    expect(env.ENVIRONMENT).toBe("prod");
  });

  it("rejects invalid enum values", () => {
    expect(() => parseEnv({ LEXICAL_ADAPTER: "pg_search" })).toThrow(ConfigError);
  });
});

describe("policies", () => {
  const schema = {
    type: "object",
    required: ["version", "plans"],
    properties: {
      version: { type: "number" },
      plans: { type: "array", items: { type: "object" } },
    },
  };

  it("validates against JSON Schema", () => {
    expect(
      validatePolicy("plans", { version: 1, plans: [] }, schema),
    ).toEqual([]);
    expect(
      validatePolicy("plans", { plans: [] }, schema).length,
    ).toBeGreaterThan(0);
  });

  it("finds plans by name", () => {
    const policy: PlansPolicy = {
      version: 1,
      plans: [
        {
          name: "free",
          limits: {
            queriesPerMinute: 10,
            tokensPerDay: 1000,
            documents: 10,
            storageBytes: 1000,
            concurrentIngestions: 1,
            features: { graph: false, rerank: false, strictGuard: false },
          },
        },
      ],
    };
    expect(findPlan(policy, "free")?.name).toBe("free");
    expect(findPlan(policy, "pro")).toBeUndefined();
  });
});
