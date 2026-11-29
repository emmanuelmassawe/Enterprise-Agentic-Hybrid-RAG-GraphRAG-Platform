import { Hono } from "hono";
import { verifyGatewayMarker } from "@platform/auth";
import { problemResponse, TenantContextSchema } from "@platform/contracts";
import { createLogger, type Logger } from "@platform/observability";
import type { ApiEnv } from "./env.js";

/**
 * Private api Worker (agent.md §5.1): no public route. Every request must
 * carry a valid gateway-signed marker (HMAC over requestId+tenantId+ts);
 * without it the request is rejected. Trusted headers (X-Tenant-Id, …)
 * are set by the gateway only — the gateway strips client-supplied ones.
 *
 * Phase 0 routes: health probes, warmup stub, ping (tenant-context echo
 * for the gateway→api acceptance test). Feature routes land in their
 * phase (documents/search Phase 1, agent Phase 3, …).
 */
export interface ApiDeps {
  env: ApiEnv;
  logger: Logger;
}

/** Validated tenant context set by the auth middleware (§5.1). */
export interface ApiTenantContext {
  tenantId: string;
  userId: string;
  role: string;
  plan: string;
  requestId: string;
}

type ApiVariables = { tenantContext: ApiTenantContext };
type ApiApp = Hono<{ Variables: ApiVariables }>;

export function createApiApp(deps: ApiDeps): ApiApp {
  const app = new Hono<{ Variables: ApiVariables }>();

  app.use("*", async (c, next) => {
    const req = c.req.raw;
    const requestId = req.headers.get("x-request-id") ?? "";
    const tenantId = req.headers.get("x-tenant-id") ?? "";
    const marker = req.headers.get("x-gateway-marker") ?? "";

    if (!requestId || !tenantId || !marker) {
      return problemResponse("forbidden", "missing gateway marker");
    }
    const ok = await verifyGatewayMarker(deps.env.GATEWAY_SIGNING_SECRET, marker, {
      requestId,
      tenantId,
    });
    if (!ok) {
      return problemResponse("forbidden", "invalid gateway marker");
    }

    // Validate the trusted tenant context (defense in depth).
    const ctx = TenantContextSchema.safeParse({
      tenantId,
      userId: req.headers.get("x-user-id") ?? "",
      role: req.headers.get("x-role") ?? "member",
      plan: req.headers.get("x-plan") ?? "free",
      requestId,
    });
    if (!ctx.success) {
      return problemResponse("validation_failed", "invalid tenant context");
    }
    c.set("tenantContext", ctx.data);
    await next();
  });

  app.get("/healthz", (c) =>
    c.json({ status: "ok", version: "0.1.0", time: new Date().toISOString() }),
  );

  app.get("/readyz", (c) =>
    c.json({ status: "ready", checks: { api: "ok" } }),
  );

  // Best-effort warm-up (agent.md §15.4). Phase 0 stub: reports warmed
  // without touching Neon (Neon wiring lands in Phase 1).
  app.post("/v1/warmup", (c) =>
    c.json({ warmed: true, latencyMs: 0 }),
  );

  // Tenant-context echo — proves the gateway→api path end to end.
  app.get("/v1/ping", (c) => {
    const ctx = c.get("tenantContext");
    return c.json({ pong: true, tenant: ctx });
  });

  // Feature routes are added in their phase; unknown paths 404.
  app.all("*", () => problemResponse("not_found", "route not found"));

  return app;
}

export function createProductionApi(env: ApiEnv): ApiApp {
  return createApiApp({
    env,
    logger: createLogger({ service: "api" }),
  });
}
