import { consoleRouter } from "./routes/console.js";
import { Hono } from "hono";
import { warmupFailureCategory } from "./modules/health/warmup-diagnostics.js";
import { verifyGatewayMarker } from "@platform/auth";
import { TenantContextSchema, problemResponse } from "@platform/contracts";
import type { ApiApp, ApiVariables } from "./context.js";
import { scopeFromContext } from "./context.js";
import type { ApiDeps } from "./deps.js";
import { conversationsRouter, runsRouter } from "./routes/conversations.js";
import { documentsRouter } from "./routes/documents.js";
import { searchRouter } from "./routes/search.js";
import { usageRouter } from "./routes/usage.js";

/**
 * Private api Worker (agent.md §5.1): no public route, every business request
 * must carry a valid gateway-signed marker. Trusted headers (X-Tenant-Id, …)
 * are set by the gateway only; the gateway strips client-supplied copies.
 *
 * Liveness/readiness probes are exempt from the marker check: they disclose no
 * tenant data and must stay reachable for orchestrators (§5.3, §20.2).
 */

const PUBLIC_PATHS = new Set(["/healthz", "/readyz"]);

export function createApiApp(deps: ApiDeps): ApiApp {
  const app = new Hono<{ Variables: ApiVariables }>();

  app.use("*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (PUBLIC_PATHS.has(path)) return next();

    const req = c.req.raw;
    const requestId = req.headers.get("x-request-id") ?? "";
    const tenantId = req.headers.get("x-tenant-id") ?? "";
    const marker = req.headers.get("x-gateway-marker") ?? "";

    if (!requestId || !tenantId || !marker) {
      return problemResponse("forbidden", "missing gateway marker");
    }
    const ok = await verifyGatewayMarker(
      deps.env.GATEWAY_SIGNING_SECRET,
      marker,
      {
        requestId,
        tenantId,
      },
    );
    if (!ok) return problemResponse("forbidden", "invalid gateway marker");

    // Validate the trusted tenant context (defense in depth, §12.1).
    const ctx = TenantContextSchema.safeParse({
      tenantId,
      userId: req.headers.get("x-user-id") ?? "",
      role: req.headers.get("x-role") ?? "member",
      plan: req.headers.get("x-plan") ?? "free",
      requestId,
    });
    if (!ctx.success)
      return problemResponse("validation_failed", "invalid tenant context");

    c.set("tenantContext", ctx.data);
    await next();
  });

  // ── Probes ──────────────────────────────────────────────────────────────
  app.get("/healthz", (c) =>
    c.json({ status: "ok", version: "0.2.0", time: new Date().toISOString() }),
  );

  app.get("/readyz", async (c) => {
    const dbOk = await deps.backend.health.ping().catch(() => false);
    const checks = {
      api: "ok" as const,
      database: dbOk ? ("ok" as const) : ("fail" as const),
    };
    const ready = dbOk;
    return c.json(
      { status: ready ? "ready" : "not_ready", checks },
      ready ? 200 : 503,
    );
  });

  // Best-effort warm-up (§15.4): wakes Neon and touches the tenant's hot rows.
  // Rate-limited at the gateway; performs no LLM call and returns no data.
  app.post("/v1/warmup", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    try {
      const warm = await deps.backend.health.warm(scope.tenantId);
      return c.json({ warmed: true, latencyMs: warm.latencyMs });
    } catch (error) {
      deps.logger.warn("database warmup failed", {
        requestId: c.get("tenantContext").requestId,
        category: warmupFailureCategory(error),
      });
      // Warm-up is best-effort: a failure must never break the console (§15.4).
      return c.json({ warmed: false, latencyMs: 0 });
    }
  });

  // Tenant-context echo — proves the gateway→api path end to end (§21 P0).
  app.get("/v1/ping", (c) =>
    c.json({ pong: true, tenant: c.get("tenantContext") }),
  );

  // ── Feature routes (Phase 1) ────────────────────────────────────────────
  app.route("/v1/conversations", conversationsRouter(deps));
  app.route("/v1/runs", runsRouter(deps));
  app.route("/v1/documents", documentsRouter(deps));
  app.route("/v1/search", searchRouter(deps));
  app.route("/v1/usage", usageRouter(deps));
  app.route("/v1", consoleRouter(deps));

  app.notFound(() => problemResponse("not_found", "route not found"));

  app.onError((error, c) => {
    // Log the shape, never the message: provider/SQL errors can carry content
    // fragments (§12.4). Request id ties it to the gateway's log line.
    const requestId = c.req.raw.headers.get("x-request-id") ?? "";
    deps.logger.error("unhandled api error", {
      requestId,
      name: error instanceof Error ? error.name : "unknown",
    });
    return problemResponse("internal", "internal error");
  });

  return app;
}
