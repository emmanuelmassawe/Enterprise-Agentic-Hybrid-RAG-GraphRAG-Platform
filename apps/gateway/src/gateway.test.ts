import { describe, expect, it } from "vitest";
import { DevAuthProvider, devToken, verifyGatewayMarker } from "@platform/auth";
import { createLogger } from "@platform/observability";
import type { PlansPolicy } from "@platform/config";
import { createGatewayApp } from "./app.js";
import type { GatewayEnv } from "./env.js";
import {
  allowAllBudget,
  InMemoryRateLimiter,
  neverDisabled,
  staticPlanResolver,
  type KillSwitch,
} from "./ports.js";

const plans: PlansPolicy = {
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

function setup(overrides: Partial<GatewayEnv> = {}, killSwitch?: KillSwitch) {
  const forwarded: Request[] = [];
  const env: GatewayEnv = {
    ENVIRONMENT: "dev",
    CORS_ALLOWED_ORIGINS: "http://localhost:5173,https://app.example.com",
    GATEWAY_SIGNING_SECRET: "test-signing-secret-0123456789",
    API: {
      async fetch(req: Request): Promise<Response> {
        forwarded.push(req);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        });
      },
    },
    ...overrides,
  };
  const app = createGatewayApp({
    env,
    auth: new DevAuthProvider(),
    plans,
    rateLimiter: new InMemoryRateLimiter(1000, 1000),
    budget: allowAllBudget(),
    killSwitch: killSwitch ?? neverDisabled(),
    planResolver: staticPlanResolver(plans),
    logger: createLogger({}, () => {}),
  });
  return { app, forwarded, env };
}

const token = devToken("tenant-1", "user-1", "admin");

describe("gateway", () => {
  it("serves /healthz without auth", async () => {
    const { app } = setup();
    const res = await app.request("http://localhost/healthz");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("rejects unauthenticated /v1 requests", async () => {
    const { app } = setup();
    const res = await app.request("http://localhost/v1/search");
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("unauthorized");
  });

  it("forwards authenticated requests with trusted headers + marker", async () => {
    const { app, forwarded } = setup();
    const res = await app.request("http://localhost/v1/search", {
      headers: {
        authorization: `Bearer ${token}`,
        "x-request-id": "req_test_1",
        // Spoof attempts must be stripped:
        "x-tenant-id": "evil-tenant",
        "x-user-id": "evil-user",
        "x-forwarded-for": "1.2.3.4",
      },
    });
    expect(res.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    const fwd = forwarded[0]!;
    expect(fwd.headers.get("x-tenant-id")).toBe("tenant-1");
    expect(fwd.headers.get("x-user-id")).toBe("user-1");
    expect(fwd.headers.get("x-role")).toBe("admin");
    expect(fwd.headers.get("x-plan")).toBe("free");
    expect(fwd.headers.get("authorization")).toBeNull();
    const marker = fwd.headers.get("x-gateway-marker")!;
    expect(
      await verifyGatewayMarker("test-signing-secret-0123456789", marker, {
        requestId: "req_test_1",
        tenantId: "tenant-1",
      }),
    ).toBe(true);
  });

  it("answers CORS preflight before auth for allowed origins", async () => {
    const { app } = setup();
    const res = await app.request("http://localhost/v1/search", {
      method: "OPTIONS",
      headers: { origin: "https://app.example.com" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://app.example.com",
    );
  });

  it("gives disallowed origins no CORS headers (acceptance criterion)", async () => {
    const { app } = setup();
    const res = await app.request("http://localhost/v1/search", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example.com" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("adds CORS headers to allowed-origin responses", async () => {
    const { app } = setup();
    const res = await app.request("http://localhost/healthz", {
      headers: { origin: "http://localhost:5173" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const exposed = res.headers
      .get("access-control-expose-headers")!
      .toLowerCase();
    expect(exposed).toContain("x-run-id");
    expect(exposed).toContain("idempotency-replayed");
  });

  it("enforces the kill switch", async () => {
    const { app } = setup(
      {},
      {
        async isGloballyDisabled() {
          return true;
        },
        async isTenantDisabled() {
          return false;
        },
        async isFeatureDisabled() {
          return false;
        },
      },
    );
    const res = await app.request("http://localhost/v1/search", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(503);
  });

  it("rate-limits abusive keys", async () => {
    // Replace limiter with a tiny one via a fresh app.
    const tiny = createGatewayApp({
      env: {
        ENVIRONMENT: "dev",
        CORS_ALLOWED_ORIGINS: "http://localhost:5173",
        GATEWAY_SIGNING_SECRET: "s",
        API: {
          async fetch() {
            return new Response("ok");
          },
        },
      },
      auth: new DevAuthProvider(),
      plans,
      rateLimiter: new InMemoryRateLimiter(1, 0),
      budget: allowAllBudget(),
      killSwitch: neverDisabled(),
      planResolver: staticPlanResolver(plans),
      logger: createLogger({}, () => {}),
    });
    const first = await tiny.request("http://localhost/v1/search", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(first.status).toBe(200);
    const second = await tiny.request("http://localhost/v1/search", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
  });

  it("rejects oversized bodies", async () => {
    const { app } = setup();
    const res = await app.request("http://localhost/v1/search", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": "2000000",
      },
      body: "{}",
    });
    expect(res.status).toBe(400);
  });
});
