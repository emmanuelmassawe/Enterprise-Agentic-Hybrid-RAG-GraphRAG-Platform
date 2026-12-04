import { describe, expect, it, vi } from "vitest";
import { signGatewayMarker } from "@platform/auth";
import { createApiApp } from "./app.js";
import { createTestDeps, TEST_GATEWAY_SECRET, testEnv } from "./testing/deps.js";
import { TENANT_A, USER_A } from "./testing/fakes.js";

/**
 * Private api Worker surface (agent.md §5.1, §21 P0/P1).
 *
 * The marker check is the security boundary: this Worker has no public route,
 * so anything that reaches it without a valid gateway-signed marker is either a
 * misconfiguration or an attacker inside the account.
 */

async function signedHeaders(
  params: { requestId?: string; tenantId?: string; role?: string; plan?: string } = {},
) {
  const requestId = params.requestId ?? "req_1";
  const tenantId = params.tenantId ?? TENANT_A;
  const marker = await signGatewayMarker(TEST_GATEWAY_SECRET, {
    requestId,
    tenantId,
    timestamp: Date.now(),
  });
  return {
    "x-request-id": requestId,
    "x-tenant-id": tenantId,
    "x-user-id": params.tenantId ? USER_A : USER_A,
    "x-role": params.role ?? "admin",
    "x-plan": params.plan ?? "free",
    "x-gateway-marker": marker,
  };
}

function setup(env = testEnv()) {
  const test = createTestDeps({ env });
  return { ...test, app: createApiApp(test.deps) };
}

describe("api (private Worker)", () => {
  it("rejects requests without a gateway marker", async () => {
    const { app } = setup();
    const res = await app.request("http://api/v1/ping");
    expect(res.status).toBe(403);
  });

  it("rejects requests with a forged marker", async () => {
    const { app } = setup();
    const res = await app.request("http://api/v1/ping", {
      headers: {
        "x-request-id": "req_1",
        "x-tenant-id": TENANT_A,
        "x-gateway-marker": "forged.123",
      },
    });
    expect(res.status).toBe(403);
  });

  it("rejects a marker signed for a different tenant (header swap)", async () => {
    const { app } = setup();
    // Marker bound to TENANT_A, but the trusted header claims TENANT_B.
    const headers = await signedHeaders();
    headers["x-tenant-id"] = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const res = await app.request("http://api/v1/ping", { headers });
    expect(res.status).toBe(403);
  });

  it("serves /v1/ping with a valid marker (gateway→api path)", async () => {
    const { app } = setup();
    const res = await app.request("http://api/v1/ping", { headers: await signedHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pong: boolean; tenant: { tenantId: string; role: string } };
    expect(body.pong).toBe(true);
    expect(body.tenant.tenantId).toBe(TENANT_A);
    expect(body.tenant.role).toBe("admin");
  });

  it("rejects a non-UUID tenant id even with a valid marker (§12.1)", async () => {
    const { app } = setup();
    const requestId = "req_2";
    const tenantId = "not-a-uuid";
    const marker = await signGatewayMarker(TEST_GATEWAY_SECRET, {
      requestId,
      tenantId,
      timestamp: Date.now(),
    });
    const res = await app.request("http://api/v1/ping", {
      headers: {
        "x-request-id": requestId,
        "x-tenant-id": tenantId,
        "x-user-id": USER_A,
        "x-role": "admin",
        "x-plan": "free",
        "x-gateway-marker": marker,
      },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { type: string };
    expect(body.type).toContain("problem");
  });

  it.each([
    ["28P01", "database_auth"], ["28000", "database_auth"],
    ["08006", "database_connection"], ["42501", "database_permission"],
    ["42P01", "database_schema"], ["42703", "database_schema"],
    ["22P02", "database_input_or_context"], ["57014", "database_query_cancelled"],
    ["private-dsn-in-code", "unclassified"], [undefined, "unclassified"],
  ])("keeps warmup failure best-effort and logs only safe category (%s)", async (code, category) => {
    const logs: string[] = [];
    const { deps } = createTestDeps({ logSink: (line) => logs.push(line) });
    const error = Object.assign(new Error("private-dsn-and-sql-in-message"), { code });
    vi.spyOn(deps.backend.health, "warm").mockRejectedValueOnce(error);
    const app = createApiApp(deps);
    const res = await app.request("http://api/v1/warmup", {
      method: "POST", headers: await signedHeaders(),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ warmed: false, latencyMs: 0 });
    const text = logs.join("\n");
    expect(text).toContain(category);
    expect(text).toContain("req_1");
    expect(text).not.toContain("private-dsn");
    expect(text).not.toContain("private-dsn-and-sql-in-message");
  });

  it("serves POST /v1/warmup without touching a provider (§15.4)", async () => {
    const { app, world } = setup();
    const res = await app.request("http://api/v1/warmup", {
      method: "POST",
      headers: await signedHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { warmed: boolean };
    expect(body.warmed).toBe(true);
    expect(world.calls.llm).toBe(0);
    expect(world.calls.embed).toBe(0);
  });

  it("exposes /healthz and /readyz without a marker (probes only)", async () => {
    const { app } = setup();
    const health = await app.request("http://api/healthz");
    expect(health.status).toBe(200);
    const ready = await app.request("http://api/readyz");
    expect(ready.status).toBe(200);
    const readyBody = (await ready.json()) as { checks: { database: string } };
    expect(readyBody.checks.database).toBe("ok");
    // Probes disclose no tenant data.
    expect(await health.text()).not.toContain(TENANT_A);
  });

  it("404s unknown routes with an RFC 9457 problem", async () => {
    const { app } = setup();
    const res = await app.request("http://api/v1/nope", { headers: await signedHeaders() });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as { code: string; status: number };
    expect(body.code).toBe("not_found");
    expect(body.status).toBe(404);
  });
});
