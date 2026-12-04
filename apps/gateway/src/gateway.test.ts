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
  type BudgetChecker,
  type RateLimiter,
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

function setup(
  overrides: Partial<GatewayEnv> = {},
  killSwitch?: KillSwitch,
  policies: { budget?: BudgetChecker; rateLimiter?: RateLimiter } = {},
) {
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
    rateLimiter: policies.rateLimiter ?? new InMemoryRateLimiter(1000, 1000),
    budget: policies.budget ?? allowAllBudget(),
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

  it.each([undefined, "", "req_browser_supplied"])(
    "forwards a nonempty request ID matching response and marker (input: %s)",
    async (suppliedId) => {
      const received: string[] = [];
      const secret = "test-signing-secret-0123456789";
      const { app } = setup({
        API: {
          async fetch(req: Request) {
            const requestId = req.headers.get("x-request-id") ?? "";
            const tenantId = req.headers.get("x-tenant-id") ?? "";
            const marker = req.headers.get("x-gateway-marker") ?? "";
            // Private API's mandatory-header and cryptographic boundary, not
            // the permissive 200 fake used by older gateway forwarding tests.
            if (!requestId || !tenantId || !marker)
              return new Response(null, { status: 403 });
            if (
              !(await verifyGatewayMarker(secret, marker, {
                requestId,
                tenantId,
              }))
            ) {
              return new Response(null, { status: 403 });
            }
            received.push(requestId);
            expect(tenantId).toBe("a82fba58-9037-4ec8-93ea-05618c5f530d");
            expect(req.headers.get("x-user-id")).toBe("user_synthetic");
            expect(req.headers.get("x-role")).toBe("member");
            expect(req.headers.get("authorization")).toBeNull();
            return Response.json({ ok: true });
          },
        },
      });
      const memberToken = devToken(
        "a82fba58-9037-4ec8-93ea-05618c5f530d",
        "user_synthetic",
        "member",
      );
      for (const path of ["/v1/ping", "/v1/warmup"]) {
        const res = await app.request(`https://gateway${path}`, {
          method: path.endsWith("warmup") ? "POST" : "GET",
          headers: {
            authorization: `Bearer ${memberToken}`,
            origin: "https://app.example.com",
            ...(suppliedId === undefined ? {} : { "x-request-id": suppliedId }),
            "x-gateway-marker": "forged.client-marker",
            "x-tenant-id": "forged-tenant",
          },
        });
        expect(res.status).toBe(200);
        const id = res.headers.get("x-request-id");
        expect(id).toBe(received.at(-1));
        if (suppliedId) expect(id).toBe(suppliedId);
        else expect(id).toMatch(/^req_[0-9a-f]{32}$/);
        expect(res.headers.get("access-control-allow-origin")).toBe(
          "https://app.example.com",
        );
      }
      if (!suppliedId) expect(new Set(received).size).toBe(2);
    },
  );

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

  it.each([undefined, "Bearer invalid-session-token"])(
    "returns readable 401 to allowed origin without forwarding: %s",
    async (authorization) => {
      const { app, forwarded } = setup();
      const res = await app.request("https://gateway/v1/ping", {
        headers: {
          origin: "https://app.example.com",
          ...(authorization ? { authorization } : {}),
        },
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("x-request-id")).toMatch(/^req_[0-9a-f]{32}$/);
      expect(res.headers.get("access-control-allow-origin")).toBe(
        "https://app.example.com",
      );
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("strict-transport-security")).toContain(
        "max-age=",
      );
      expect(((await res.json()) as { detail: string }).detail).not.toContain(
        "invalid-session-token",
      );
      expect(forwarded).toHaveLength(0);
    },
  );

  it.each([
    "https://evil.example.com",
    "https://app.example.com.evil.invalid",
    "null",
  ])("does not grant CORS on auth failure to %s", async (origin) => {
    const { app, forwarded } = setup();
    const res = await app.request("https://gateway/v1/ping", {
      headers: { origin },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("vary")).toContain("Origin");
    expect(forwarded).toHaveLength(0);
  });

  it("adds CORS on early body/content-type/HTTPS validation failures", async () => {
    const { app, forwarded } = setup();
    for (const headers of [
      { "content-length": "2000000", "content-type": "application/json" },
      { "content-type": "text/plain" },
    ] as Record<string, string>[]) {
      const res = await app.request("https://gateway/v1/warmup", {
        method: "POST",
        body: "{}",
        headers: {
          ...headers,
          origin: "https://app.example.com",
          authorization: `Bearer ${token}`,
        },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("access-control-allow-origin")).toBe(
        "https://app.example.com",
      );
    }
    const prod = setup({ ENVIRONMENT: "prod" });
    const res = await prod.app.request("http://gateway/v1/ping", {
      headers: { origin: "https://app.example.com" },
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://app.example.com",
    );
    expect(forwarded).toHaveLength(0);
  });

  it("retains retry headers on early rate rejection with CORS", async () => {
    const { app, forwarded } = setup({}, undefined, {
      rateLimiter: {
        async check() {
          return { allowed: false, retryAfterS: 17 };
        },
      },
    });
    const res = await app.request("https://gateway/v1/ping", {
      headers: {
        origin: "https://app.example.com",
        authorization: `Bearer ${token}`,
      },
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("17");
    expect(res.headers.get("ratelimit-remaining")).toBe("0");
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "https://app.example.com",
    );
    expect(forwarded).toHaveLength(0);
  });

  it("retains kill-switch and budget denials while making them readable", async () => {
    const kill: KillSwitch = {
      async isGloballyDisabled() {
        return true;
      },
      async isTenantDisabled() {
        return false;
      },
      async isFeatureDisabled() {
        return false;
      },
    };
    for (const [settings, status] of [
      [setup({}, kill), 503],
      [
        setup({}, undefined, {
          budget: {
            async check() {
              return { allowed: false };
            },
          },
        }),
        429,
      ],
    ] as const) {
      const res = await settings.app.request("https://gateway/v1/ping", {
        headers: {
          origin: "https://app.example.com",
          authorization: `Bearer ${token}`,
        },
      });
      expect(res.status).toBe(status);
      expect(res.headers.get("access-control-allow-origin")).toBe(
        "https://app.example.com",
      );
      expect(settings.forwarded).toHaveLength(0);
    }
  });

  it("owns CORS on upstream responses and preserves other Vary entries", async () => {
    const { app } = setup({
      API: {
        async fetch() {
          return new Response("upstream failure", {
            status: 403,
            headers: {
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Allow-Credentials": "true",
              Vary: "Accept-Encoding",
              "Retry-After": "12",
            },
          });
        },
      },
    });
    for (const origin of [
      "https://app.example.com",
      "https://evil.example.com",
      undefined,
    ]) {
      const res = await app.request("https://gateway/v1/ping", {
        headers: {
          ...(origin ? { origin } : {}),
          authorization: `Bearer ${token}`,
        },
      });
      expect(res.status).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBe(
        origin === "https://app.example.com" ? origin : null,
      );
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
      expect(res.headers.get("vary")).toBe("Accept-Encoding, Origin");
      expect(res.headers.get("retry-after")).toBe("12");
    }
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
