import { describe, expect, it } from "vitest";
import { buildOpenApiDocument } from "./openapi.js";
import { problem, problemResponse } from "./errors.js";
import { RequestIdSchema, TenantContextSchema } from "./schemas.js";

describe("problem details (RFC 9457)", () => {
  it("uses stable codes and statuses", () => {
    const p = problem("rate_limited", "slow down", { retry_after_s: 30 });
    expect(p.status).toBe(429);
    expect(p.code).toBe("rate_limited");
    expect(p.type).toContain("rate_limited");
    expect(p.retry_after_s).toBe(30);
  });

  it("problemResponse sets application/problem+json", async () => {
    const res = problemResponse("unauthorized");
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("unauthorized");
  });
});

describe("schemas", () => {
  it("rejects unsafe request ids", () => {
    expect(RequestIdSchema.safeParse("abc-123_X.y").success).toBe(true);
    expect(RequestIdSchema.safeParse("has space").success).toBe(false);
    expect(RequestIdSchema.safeParse("").success).toBe(false);
  });

  it("validates tenant context", () => {
    const ok = TenantContextSchema.safeParse({
      tenantId: "00000000-0000-4000-8000-000000000001",
      userId: "user_123",
      role: "admin",
      plan: "pro",
      requestId: "req_1",
    });
    expect(ok.success).toBe(true);
    const bad = TenantContextSchema.safeParse({
      tenantId: "not-a-uuid",
      userId: "user_123",
      role: "admin",
      plan: "pro",
      requestId: "req_1",
    });
    expect(bad.success).toBe(false);
  });
});

describe("openapi", () => {
  it("documents the Phase 0 edge contract", () => {
    const doc = buildOpenApiDocument() as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining(["/healthz", "/readyz", "/v1/warmup"]),
    );
  });
});
