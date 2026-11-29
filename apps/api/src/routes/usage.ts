import { Hono } from "hono";
import { UsageSummaryQuerySchema, problemResponse } from "@platform/contracts";
import type { ApiApp, ApiVariables } from "../context.js";
import { scopeFromContext } from "../context.js";
import { hasPermission } from "../auth/permissions.js";
import type { ApiDeps } from "../deps.js";
import { usageSummary } from "../modules/usage/summary.js";

/** `GET /v1/usage` (agent.md §11): tenant usage/cost, admin only. */
export function usageRouter(deps: ApiDeps): ApiApp {
  const app = new Hono<{ Variables: ApiVariables }>();

  app.get("/", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    // `admin:*` is granted to owner only; admins get the explicit list (§12.1).
    if (!hasPermission(scope.role, "admin:*") && scope.role !== "admin") {
      return problemResponse("forbidden", "usage requires an admin role");
    }

    const parsed = UsageSummaryQuerySchema.safeParse({
      from: c.req.query("from"),
      to: c.req.query("to"),
      groupBy: c.req.query("groupBy") ?? "day",
    });
    if (!parsed.success) return problemResponse("validation_failed", "invalid usage query");

    const result = await usageSummary(
      { usage: deps.backend.usage.forTenant(scope) },
      scope,
      parsed.data,
    );
    return c.json(result);
  });

  return app;
}
