import type { AgentToolEvent } from "@platform/contracts";
import { createAgentTools } from "./tools.js";
import { hasPermission } from "../../auth/permissions.js";
import type { ApiDeps } from "../../deps.js";
import type { TenantScope } from "../../ports/index.js";
import { createAgentRetrieval } from "./retrieval.js";
import { createAgentSafety } from "./safety.js";
import { runReadOnlyAgent } from "./run.js";
import type { AgentTrace } from "./types.js";

/** Application entry point, ready for the conversation persistence layer.
 * Scope comes from the gateway, never the JSON body. A run UUID must be unique
 * and owned by the persisted tenant conversation before this is invoked.
 */
export function executeReadOnlyRun(
  deps: ApiDeps,
  scope: TenantScope,
  params: {
    runId: string;
    query: string;
    memory?: string;
    startedAtMs?: number;
    recordStep: (step: AgentTrace) => Promise<void>;
    signal?: AbortSignal;
    onToolEvent?: (event: AgentToolEvent) => Promise<void>;
    now?: () => number;
    /** Injected for deterministic tests; production samples once per run. */
    sample?: number;
  },
) {
  if (!hasPermission(scope.role, "documents:read"))
    throw new Error("documents_read_required");
  const meter = deps.createMeter(scope);
  const bytes = new Uint32Array(1);
  const sample =
    params.sample ?? (crypto.getRandomValues(bytes)[0] ?? 0) / 4294967296;
  const retrieval = createAgentRetrieval(deps, scope, params.runId, meter);
  return runReadOnlyAgent(
    {
      scope,
      runId: params.runId,
      policy: deps.policies.agent,
      llm: deps.llm,
      prices: deps.prices,
      meter,
      retrieval,
      tools: createAgentTools(
        deps,
        scope,
        params.runId,
        retrieval,
        params.onToolEvent,
      ),
      safety: createAgentSafety(deps.policies, sample),
      recordStep: params.recordStep,
      signal: params.signal,
      now: params.now,
    },
    {
      query: params.query,
      memory: params.memory,
      startedAtMs: params.startedAtMs,
    },
  );
}
