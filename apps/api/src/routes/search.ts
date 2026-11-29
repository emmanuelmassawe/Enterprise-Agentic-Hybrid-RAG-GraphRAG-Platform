import { Hono } from "hono";
import { SearchRequestSchema, problemResponse } from "@platform/contracts";
import type { ApiApp, ApiVariables } from "../context.js";
import { scopeFromContext } from "../context.js";
import { hasPermission } from "../auth/permissions.js";
import type { ApiDeps } from "../deps.js";
import { search } from "../modules/retrieval/search.js";

/**
 * `POST /v1/search` (agent.md §11): retrieval only, no LLM.
 *
 * The tenant is taken from the verified context; the request body carries no
 * tenant field at all (§12.1). Metering is flushed as ONE `events` message
 * after the response is built (§4.6, §14.3).
 */
export function searchRouter(deps: ApiDeps): ApiApp {
  const app = new Hono<{ Variables: ApiVariables }>();

  app.post("/", async (c) => {
    const scope = scopeFromContext(c.get("tenantContext"));
    if (!hasPermission(scope.role, "documents:read")) {
      return problemResponse("forbidden", "documents:read required");
    }

    const parsed = SearchRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return problemResponse("validation_failed", "invalid search request");
    }

    const meter = deps.createMeter(scope);
    try {
      const result = await search(
        {
          vector: deps.backend.vector.forTenant(scope),
          lexical: deps.backend.lexical.forTenant(scope),
          hydrator: deps.backend.hydrator.forTenant(scope),
          documents: deps.backend.documents.forTenant(scope),
          embeddings: deps.embeddings,
          cache: deps.cache,
          policy: deps.policies.retrieval,
          meter,
          // Phase 2 stages (§8.1, §8.4). All optional: `search` treats an absent
          // reranker as "keep the fused order" and an absent graph leg as
          // `degraded: ["graph"]` for the routes that asked for one.
          ...(deps.reranker ? { reranker: deps.reranker } : {}),
          ...(deps.backend.entities
            ? { entityLinker: deps.backend.entities.forTenant(scope) }
            : {}),
          ...(deps.backend.graph ? { graph: deps.backend.graph.forTenant(scope) } : {}),
          // Breakers are per-isolate and shared across requests; passing them in
          // (rather than letting `search` build them) is what makes that true.
          ...(deps.graphBreaker ? { graphBreaker: deps.graphBreaker } : {}),
          ...(deps.rerankBreaker ? { rerankBreaker: deps.rerankBreaker } : {}),
        },
        scope,
        parsed.data,
      );
      // Queue operation for the metering message itself (§4.6: meter queue ops).
      meter.record({
        kind: "queue",
        provider: "cloudflare",
        model: "events",
        units: 1,
        subjectId: scope.requestId,
        meta: { queue: "events", hits: result.hits.length, degraded: result.degraded },
      });
      await meter.flush();
      return c.json(result);
    } catch (error) {
      await meter.flush();
      if (error instanceof Error && error.name === "FreeTierDataBlockedError") {
        return problemResponse("forbidden", "tenant data is blocked on the free LLM tier");
      }
      deps.logger.error("search failed", { requestId: scope.requestId });
      return problemResponse("service_unavailable", "retrieval is temporarily unavailable");
    }
  });

  return app;
}
