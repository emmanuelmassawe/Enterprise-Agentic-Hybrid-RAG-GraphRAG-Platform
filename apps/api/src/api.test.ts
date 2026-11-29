import { describe, expect, it } from "vitest";
import { signGatewayMarker } from "@platform/auth";
import { createLogger } from "@platform/observability";
import { createApiApp } from "./app.js";

const SECRET = "test-signing-secret-0123456789";

async function signedHeaders(requestId = "req_1", tenantId = "11111111-2222-4333-8444-555555555555") {
  const marker = await signGatewayMarker(SECRET, {
    requestId,
    tenantId,
    timestamp: Date.now(),
  });
  return {
    "x-request-id": requestId,
    "x-tenant-id": tenantId,
    "x-user-id": "user-1",
    "x-role": "admin",
    "x-plan": "free",
    "x-gateway-marker": marker,
  };
}

function setup() {
  return createApiApp({
    env: { ENVIRONMENT: "dev", GATEWAY_SIGNING_SECRET: SECRET },
    logger: createLogger({}, () => {}),
  });
}

describe("api (private Worker)", () => {
  it("rejects requests without a gateway marker", async () => {
    const app = setup();
    const res = await app.request("http://api/v1/ping");
    expect(res.status).toBe(403);
  });

  it("rejects requests with a forged marker", async () => {
    const app = setup();
    const res = await app.request("http://api/v1/ping", {
      headers: {
        "x-request-id": "req_1",
        "x-tenant-id": "11111111-2222-4333-8444-555555555555",
        "x-gateway-marker": "forged.123",
      },
    });
    expect(res.status).toBe(403);
  });

  it("serves /v1/ping with a valid marker (gateway→api path)", async () => {
    const app = setup();
    const res = await app.request("http://api/v1/ping", {
      headers: await signedHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pong: boolean; tenant: { tenantId: string } };
    expect(body.pong).toBe(true);
    expect(body.tenant.tenantId).toBe("11111111-2222-4333-8444-555555555555");
  });

  it("serves /v1/warmup stub", async () => {
    const app = setup();
    const res = await app.request("http://api/v1/warmup", {
      method: "POST",
      headers: await signedHeaders(),
    });
    expect(res.status).toBe(200);
  });

  it("404s unknown routes", async () => {
    const app = setup();
    const res = await app.request("http://api/v1/documents", {
      headers: await signedHeaders(),
    });
    expect(res.status).toBe(404);
  });
});
