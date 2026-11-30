import {
  ReadOnlyToolCallSchema,
  type AgentToolEvent,
  type ReadOnlyToolCall,
  type RetrievalRoute,
} from "@platform/contracts";
import { principalKeys, type StepEstimate } from "@platform/core";
import { hasPermission } from "../../auth/permissions.js";
import type { ApiDeps } from "../../deps.js";
import type { TenantScope } from "../../ports/index.js";
import { agentDeadline } from "./run.js";
import type { AgentEvidence, AgentRetrieval } from "./types.js";

export interface ToolContext {
  signal: AbortSignal;
  route: RetrievalRoute;
  flagged: boolean;
  hasRisk?: () => boolean;
  reserve: (estimate: StepEstimate) => void;
  check: (text: string) => Promise<string>;
}
export interface AgentTools {
  execute(
    input: unknown,
    context: ToolContext,
  ): Promise<AgentEvidence & { observations?: string; resultCount?: number }>;
}

/** One closed catalog; no method names, query text, identity or policy supplied
 * by the model are ever used to select an arbitrary backend operation. */
export function createAgentTools(
  deps: ApiDeps,
  scope: TenantScope,
  runId: string,
  retrieval: AgentRetrieval,
  onEvent?: (event: AgentToolEvent) => Promise<void>,
): AgentTools {
  const policy = deps.policies.agent;
  const audit = deps.backend.toolAudit.forTenant(scope);
  const keys = principalKeys({ userId: scope.userId, roles: scope.roles });
  let index = 0;
  return {
    async execute(input, context) {
      const callIndex = index++;
      const parsed = ReadOnlyToolCallSchema.safeParse(input);
      const tool = parsed.success ? parsed.data.name : null;
      let tier: AgentToolEvent["tier"] = null;
      const record = async (
        phase: AgentToolEvent["phase"],
        reason: AgentToolEvent["reason"],
        resultCount = 0,
      ) => {
        const event = { callIndex, tool, phase, tier, reason, resultCount };
        // Never let an unavailable audit sink turn into an unrecorded tool read.
        await audit.record(runId, event);
        await onEvent?.(event);
      };
      const deny = async (reason: AgentToolEvent["reason"]): Promise<never> => {
        await record("denied", reason);
        throw new Error(`tool_${reason}`);
      };
      if (!parsed.success) return deny("invalid_call");
      if (context.signal.aborted) return deny("cancelled");
      const call: ReadOnlyToolCall = parsed.data;
      const hitl = deps.policies.hitl;
      const baseTier = hitl.readOnlyTools[call.name];
      const tierPolicies = hitl.tiers.filter((p) => p.tier === baseTier);
      const escalated =
        context.flagged &&
        (hitl.escalation.guardFlag || hitl.escalation.injectionSuspected);
      tier = baseTier === "T0" ? (escalated ? "T1" : "T0") : null;
      // Phase 3 implements T0 only. Escalation is NEVER downgraded/auto-approved;
      // the approval/resume machinery belongs to Phase 4.
      if (
        !hasPermission(scope.role, "documents:read") ||
        baseTier !== "T0" ||
        tier !== "T0" ||
        tierPolicies.length !== 1 ||
        tierPolicies[0]!.requiresApproval ||
        tierPolicies[0]!.requiresSecondApprover ||
        tierPolicies[0]!.requiresStepUpAuth
      )
        return deny("policy_denied");
      if (
        call.name === "graph_explore" &&
        !deps.policies.plans.plans.find((p) => p.name === scope.plan)?.limits
          .features.graph
      )
        return deny("policy_denied");
      try {
        context.reserve({
          llmCalls: 0,
          inputTokens: 0,
          toolCalls: 1,
          costMicroUsd: 0,
        });
      } catch {
        return deny("budget_denied");
      }
      await record("started", "ok");
      try {
        const serialized =
          call.name === "search_knowledge" ? call.arguments.query : "";
        // Guard composition is application-owned, not a model's safety verdict.
        if ((await context.check(serialized)) !== serialized)
          throw new Error("tool_argument_changed");
        if (
          (context.flagged || context.hasRisk?.()) &&
          (hitl.escalation.guardFlag || hitl.escalation.injectionSuspected)
        ) {
          tier = "T1";
          return deny("policy_denied");
        }
        if (context.signal.aborted) throw new Error("tool_cancelled");
        const result = await agentDeadline<
          AgentEvidence & { observations?: string; resultCount?: number }
        >(
          context.signal,
          policy.execution.retrievalTimeoutMs,
          async (signal) => {
            const hydrate = (ids: readonly string[]) =>
              deps.backend.hydrator.forTenant(scope).hydrate({
                hits: [...new Set(ids)].map((id) => ({
                  id,
                  score: 0,
                  channels: [],
                })),
                principalKeys: keys,
                includeQuarantined: false,
                snippetChars: 0,
                textChars: policy.prompts.maxUntrustedCharsPerChunk,
              });
            switch (call.name) {
              case "search_knowledge":
                return retrieval.retrieve({
                  query: call.arguments.query,
                  filters: call.arguments.filters,
                  allowGraph:
                    deps.policies.plans.plans.find((p) => p.name === scope.plan)
                      ?.limits.features.graph === true,
                  route: context.route,
                  signal,
                  reserve: context.reserve,
                });
              case "get_chunks":
                return {
                  chunks: await hydrate(call.arguments.ids),
                  degraded: [],
                };
              case "list_documents": {
                const page = await deps.backend.documents
                  .forTenant(scope)
                  .list({ principalKeys: keys, limit: call.arguments.limit });
                // Metadata-only: the runner does not promote this to citation evidence.
                const documents = page.items
                  .filter(
                    (d) =>
                      !d.deletedAt &&
                      (d.status === "searchable" || d.status === "ready"),
                  )
                  .slice(0, call.arguments.limit)
                  .map((d) => ({ id: d.id, title: d.title.slice(0, 200) }));
                return {
                  chunks: [],
                  degraded: [],
                  observations: JSON.stringify({ documents }),
                  resultCount: documents.length,
                };
              }
              case "graph_explore": {
                const graph = deps.backend.graph?.forTenant(scope);
                if (!graph || (deps.graphBreaker && !deps.graphBreaker.allow()))
                  return { chunks: [], degraded: ["graph"] };
                try {
                  const result = await agentDeadline(
                    signal,
                    deps.policies.retrieval.timeouts.graphMs,
                    () =>
                      graph.retrieve({
                        entityIds: call.arguments.entities,
                        template:
                          call.arguments.hops > 1 ? "paths" : "neighborhood",
                        hops: Math.min(
                          call.arguments.hops,
                          deps.policies.retrieval.graphHops,
                        ),
                        k: policy.execution.maxEvidenceChunks,
                        requestId: scope.requestId,
                      }),
                  );
                  deps.graphBreaker?.onSuccess();
                  return {
                    chunks: await hydrate(
                      result.hits
                        .slice(0, policy.execution.maxEvidenceChunks)
                        .map((hit) => hit.id),
                    ),
                    degraded: [],
                  };
                } catch {
                  deps.graphBreaker?.onFailure();
                  if (signal.aborted) throw new Error("tool_cancelled");
                  return { chunks: [], degraded: ["graph"] };
                }
              }
            }
          },
        );
        if (context.signal.aborted) throw new Error("tool_cancelled");
        // Bound raw tool output before it can become model context; the runner
        // applies per-chunk guards and the aggregate context cap again.
        const safe = {
          ...result,
          chunks: result.chunks
            .slice(0, policy.execution.maxEvidenceChunks)
            .map((c) => ({
              ...c,
              text: c.text.slice(0, policy.prompts.maxUntrustedCharsPerChunk),
            })),
        } as AgentEvidence & { observations?: string; resultCount?: number };
        await record("succeeded", "ok", safe.resultCount ?? safe.chunks.length);
        return safe;
      } catch {
        await record(
          "failed",
          context.signal.aborted ? "cancelled" : "execution_failed",
        );
        throw new Error("tool_execution_failed");
      }
    },
  };
}
