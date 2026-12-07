import { Hono } from "hono";
import {
  ConsoleQuerySchema,
  problemResponse,
  type ConsoleView,
} from "@platform/contracts";
import type { ApiDeps } from "../deps.js";
import type { ApiApp, ApiVariables } from "../context.js";
import { scopeFromContext } from "../context.js";
import { ConsoleReadError } from "../ports/console.js";
import { readConsole } from "../modules/console/read.js";
/** Metadata only. No proposal/decision/execute endpoint is exposed. */
export function consoleRouter(deps: ApiDeps): ApiApp {
  const app = new Hono<{ Variables: ApiVariables }>();
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  for (const view of [
    "approvals",
    "review-queue",
    "audit",
  ] as const satisfies readonly ConsoleView[]) {
    app.get(`/${view}`, async (c) => {
      c.header("Cache-Control", "no-store");
      const parsed = ConsoleQuerySchema.safeParse(c.req.query());
      if (!parsed.success)
        return problemResponse("validation_failed", "invalid console query");
      try {
        return c.json(
          await readConsole(
            deps.backend.console,
            scopeFromContext(c.get("tenantContext")),
            view,
            parsed.data,
          ),
        );
      } catch (error) {
        if (error instanceof ConsoleReadError)
          return problemResponse(
            error.code,
            error.code === "forbidden"
              ? "console access denied"
              : "invalid console cursor",
          );
        deps.logger.error("console read failed", {
          requestId: c.get("tenantContext").requestId,
        });
        return problemResponse(
          "service_unavailable",
          "console data unavailable",
        );
      }
    });
  }
  return app;
}
