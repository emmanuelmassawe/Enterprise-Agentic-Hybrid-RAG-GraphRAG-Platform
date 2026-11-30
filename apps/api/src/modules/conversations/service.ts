import {
  AgentRunSchema,
  type AgentToolEvent,
  type AgentAnswer,
} from "@platform/contracts";
import { sha256Hex } from "@platform/core";
import type { ApiDeps } from "../../deps.js";
import {
  ConversationError,
  type ConversationStore,
  type StoredAgentRun,
  type TenantScope,
  type RunAccounting,
} from "../../ports/index.js";
import { executeReadOnlyRun } from "../agent/execute.js";
import { AGENT_PROMPT_VERSION } from "../agent/prompts.js";
import { AgentExecutionFailure } from "../agent/run.js";
import {
  authorizedHistory,
  rollingMemory,
  currentMemoryEvidence,
  stampsMatch,
} from "./memory.js";
import type { AgentTrace } from "../agent/types.js";

/** SHA-256-based UUIDv8, scoped to tenant/actor/operation/key. No raw key is
 * stored. Payload hashes are separate, so key reuse with changed input is 409.
 */
export async function requestObjectId(
  scope: TenantScope,
  operation: string,
  key?: string,
): Promise<string> {
  if (key === undefined) return crypto.randomUUID();
  const hash = await sha256Hex(
    JSON.stringify([scope.tenantId, scope.userId, operation, key]),
  );
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
export async function createConversation(
  deps: ApiDeps,
  scope: TenantScope,
  title: string | undefined,
  key?: string,
) {
  const input = { title: title ?? null };
  const row = await deps.backend.conversations.forTenant(scope).create({
    id: await requestObjectId(scope, "conversation", key),
    title: input.title,
    requestSha256: await sha256Hex(JSON.stringify(input)),
  });
  return { id: row.id, title: row.title, createdAt: row.createdAt };
}
export interface PreparedMessage {
  store: ConversationStore;
  run: StoredAgentRun;
  created: boolean;
  content: string;
}

/** Admit before model/tool I/O; memory is loaded only for a newly owned run. */
export async function prepareMessage(
  deps: ApiDeps,
  scope: TenantScope,
  conversationId: string,
  content: string,
  key?: string,
): Promise<PreparedMessage> {
  if (content.length > deps.policies.agent.execution.maxQueryChars)
    throw new ConversationError("validation_failed");
  const store = deps.backend.conversations.forTenant(scope);
  const id = await requestObjectId(
    scope,
    `conversation:${conversationId}:message`,
    key,
  );
  const admitted = await store.begin({
    id,
    conversationId,
    content,
    userMessageId: await requestObjectId(scope, `run:${id}:user`, id),
    requestSha256: await sha256Hex(JSON.stringify({ content })),
    promptVersion: AGENT_PROMPT_VERSION,
    leaseMs:
      deps.policies.agent.budgets.wallTimeMs +
      deps.policies.agent.conversation.completionGraceMs,
    maxConcurrentRuns: deps.policies.agent.conversation.maxConcurrentRuns,
    maxDepth: deps.policies.agent.conversation.maxDepth,
  });
  if (
    !admitted.created &&
    (admitted.run.status === "running" ||
      admitted.run.status === "failed" ||
      !admitted.run.result)
  )
    throw new ConversationError("conflict", id);
  if (!admitted.created) await authorizeReplay(deps, scope, admitted.run);
  return { store, run: admitted.run, created: admitted.created, content };
}

/** Keyed replay is NOT permission to reuse a plaintext answer cache. Re-hydrate
 * current ACLs/activity/quarantine and pin content/version hashes before release.
 */
export async function authorizeReplay(
  deps: ApiDeps,
  scope: TenantScope,
  run: StoredAgentRun,
  signal?: AbortSignal,
): Promise<AgentAnswer> {
  const answer = run.result;
  if (!answer) throw new ConversationError("conflict", run.id);
  if (answer.abstained) return answer;
  if (answer.citations.length === 0) throw new ConversationError("forbidden");
  const current = await currentMemoryEvidence(
    deps,
    scope,
    run.evidenceState,
    signal,
  );
  if (
    !stampsMatch(run.evidenceState, current) ||
    !answer.citations.every((c) =>
      current.some(
        (chunk) =>
          chunk.chunkId === c.chunkId &&
          chunk.documentId === c.documentId &&
          chunk.pageStart === c.page &&
          !chunk.flags.includes("injection_suspected") &&
          run.evidenceState.some(
            (stamp) =>
              stamp.chunkId === chunk.chunkId &&
              stamp.versionId === chunk.versionId &&
              stamp.contentHash === chunk.contentHash,
          ),
      ),
    )
  )
    throw new ConversationError("forbidden");
  return answer;
}
export async function executeMessage(
  deps: ApiDeps,
  scope: TenantScope,
  prepared: PreparedMessage,
  onStep: (step: AgentTrace) => Promise<void>,
  signal?: AbortSignal,
  onToolEvent?: (event: AgentToolEvent) => Promise<void>,
): Promise<AgentAnswer> {
  if (!prepared.created)
    return authorizeReplay(deps, scope, prepared.run, signal);
  const { store, run } = prepared;
  const started = Date.now();
  let accounting: RunAccounting | undefined;
  try {
    const history = await authorizedHistory(
      deps,
      scope,
      store,
      run.conversationId,
      signal,
    );
    const memory = rollingMemory(history, deps.policies.agent.conversation);
    const result = await executeReadOnlyRun(deps, scope, {
      memory: memory.text,
      startedAtMs: started,
      runId: run.id,
      query: prepared.content,
      signal,
      onToolEvent: async (event) => {
        await store.recordToolEvent(run.id, event);
        await onToolEvent?.(event);
      },
      recordStep: async (step) => {
        await store.recordStep(run.id, step);
        await onStep(step);
      },
    });
    accounting = { usage: result.usage, reservedUsage: result.machine.usage };
    if (signal?.aborted) throw new Error("cancelled");
    if (!result.answer.abstained && memory.stamps.length) {
      const current = await currentMemoryEvidence(
        deps,
        scope,
        memory.stamps,
        signal,
      );
      if (!stampsMatch(memory.stamps, current))
        throw new ConversationError("forbidden");
    }
    const evidenceState = result.answer.abstained
      ? []
      : [
          ...new Map(
            [...memory.stamps, ...result.evidenceState].map((s) => [
              s.chunkId,
              s,
            ]),
          ).values(),
        ];
    await store.complete({
      runId: run.id,
      assistantMessageId: await requestObjectId(
        scope,
        `run:${run.id}:assistant`,
        run.id,
      ),
      answer: result.answer,
      evidenceState,
      usage: result.usage,
      reservedUsage: result.machine.usage,
      latencyMs: Math.max(0, Date.now() - started),
      guardStats: result.guardStats,
    });
    return authorizeReplay(
      deps,
      scope,
      { ...run, result: result.answer, evidenceState },
      signal,
    );
  } catch (error) {
    // A completion may have committed even if its acknowledgement was lost.
    // `fail` only changes running rows; never overwrite a committed success.
    await store.fail(
      run.id,
      signal?.aborted ? "cancelled" : "run_failed",
      error instanceof AgentExecutionFailure
        ? {
            usage: error.usage,
            reservedUsage: error.reservedUsage,
            degraded: error.degraded,
          }
        : accounting,
    );
    throw error;
  }
}
/** GET runs is deliberately metadata-only: no historical answer can bypass the
 * replay authorization gate after a document/ACL change.
 */
export function publicRun(run: StoredAgentRun) {
  return AgentRunSchema.parse({
    id: run.id,
    conversationId: run.conversationId,
    status: run.status,
    route: run.route,
    steps: run.traces.map(({ idx, kind, state, latencyMs }) => ({
      idx,
      kind,
      state,
      latencyMs,
    })),
    ...run.usage,
    latencyMs: run.latencyMs,
    tools: run.toolEvents,
    guardStats: run.guardStats,
    degraded: run.degraded ?? run.result?.degraded ?? [],
    createdAt: run.createdAt,
    errorCode: run.errorCode,
  });
}
