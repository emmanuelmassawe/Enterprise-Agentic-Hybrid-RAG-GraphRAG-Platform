import type { ApiDeps } from "../../deps.js";
import type {
  ConversationStore,
  ConversationTurn,
  EvidenceStamp,
  TenantScope,
  HydratedChunk,
} from "../../ports/index.js";
import { principalKeys } from "@platform/core";
import { agentDeadline } from "../agent/run.js";

/** All memory is derived from owned turns, never a KV plaintext cache or a
 * model-written summary with lost provenance. Rebuild after every ACL change. */
export async function currentMemoryEvidence(
  deps: ApiDeps,
  scope: TenantScope,
  stamps: readonly EvidenceStamp[],
  signal?: AbortSignal,
): Promise<HydratedChunk[]> {
  if (!stamps.length) return [];
  if (stamps.length > deps.policies.agent.conversation.maxMemoryEvidence)
    throw new Error("memory_evidence_budget");
  return agentDeadline(
    signal,
    deps.policies.agent.execution.hydrateTimeoutMs,
    () =>
      deps.backend.hydrator.forTenant(scope).hydrate({
        hits: [...new Set(stamps.map((s) => s.chunkId))].map((id) => ({
          id,
          score: 0,
          channels: [],
        })),
        principalKeys: principalKeys({
          userId: scope.userId,
          roles: scope.roles,
        }),
        includeQuarantined: false,
        snippetChars: 0,
        textChars: 0,
      }),
  );
}
export function stampsMatch(
  stamps: readonly EvidenceStamp[],
  current: readonly HydratedChunk[],
) {
  return (
    stamps.length > 0 &&
    stamps.every((s) =>
      current.some(
        (c) =>
          c.chunkId === s.chunkId &&
          c.versionId === s.versionId &&
          c.contentHash === s.contentHash &&
          !c.flags.includes("injection_suspected"),
      ),
    )
  );
}
export async function authorizedHistory(
  deps: ApiDeps,
  scope: TenantScope,
  store: ConversationStore,
  conversationId: string,
  signal?: AbortSignal,
): Promise<ConversationTurn[]> {
  const policy = deps.policies.agent.conversation;
  const candidates = await agentDeadline(
    signal,
    deps.policies.agent.execution.hydrateTimeoutMs,
    () => store.history(conversationId, policy.historyTurns),
  );
  const selected: ConversationTurn[] = [];
  const stamps = new Map<string, EvidenceStamp>();
  for (const turn of candidates) {
    if (
      turn.answer.abstained ||
      !turn.answer.citations.length ||
      !turn.evidenceState.length ||
      !turn.answer.citations.every((c) =>
        turn.evidenceState.some((s) => s.chunkId === c.chunkId),
      )
    )
      continue;
    const next = new Map(stamps);
    let conflict = false;
    for (const s of turn.evidenceState) {
      const old = next.get(s.chunkId);
      if (
        old &&
        (old.versionId !== s.versionId || old.contentHash !== s.contentHash)
      )
        conflict = true;
      next.set(s.chunkId, s);
    }
    if (
      conflict ||
      next.size >
        policy.maxMemoryEvidence -
          deps.policies.agent.execution.maxEvidenceChunks
    )
      continue;
    selected.push(turn);
    for (const s of turn.evidenceState) stamps.set(s.chunkId, s);
  }
  const current = await currentMemoryEvidence(
    deps,
    scope,
    [...stamps.values()],
    signal,
  );
  return selected.filter(
    (t) =>
      stampsMatch(t.evidenceState, current) &&
      t.answer.citations.every((c) =>
        current.some(
          (h) =>
            h.chunkId === c.chunkId &&
            h.documentId === c.documentId &&
            h.pageStart === c.page,
        ),
      ),
  );
}

/** Deterministic extractive rolling summary. Every byte retains its run's
 * authorization dependencies. It is navigation context, NEVER factual evidence.
 * Recent turns get priority; older turns are compressed into bounded extracts.
 * No unmetered summarizer call, stored summary, or cross-conversation memory. */
export function rollingMemory(
  turns: readonly ConversationTurn[],
  policy: ApiDeps["policies"]["agent"]["conversation"],
) {
  const included: ConversationTurn[] = [];
  const recent: { question: string; previousAnswer: string }[] = [];
  const older: { question: string; previousAnswer: string }[] = [];
  let remaining = policy.memoryChars;
  let summaryRemaining = policy.summaryChars;
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const summarized =
      turns.length > policy.maxTurnsBeforeSummary && i >= policy.recentTurns;
    if (!summarized && i >= policy.maxTurnsBeforeSummary) break;
    const cap = Math.min(
      policy.turnChars,
      remaining - 96,
      summarized ? Math.floor(summaryRemaining / 2) : remaining,
    );
    if (cap < 64) continue;
    const entry = {
      question: turn.question.slice(0, Math.floor(cap / 2)),
      previousAnswer: turn.answer.citations
        .reduce(
          (text, c) =>
            text.replaceAll(
              `[${c.documentId}:${c.page ?? 0}]`,
              "[previous source]",
            ),
          turn.answer.answer,
        )
        .slice(0, Math.floor(cap / 2)),
    };
    const size = JSON.stringify(entry).length + 1;
    if (size > remaining || (summarized && size > summaryRemaining)) continue;
    (summarized ? older : recent).push(entry);
    included.push(turn);
    remaining -= size;
    if (summarized) summaryRemaining -= size;
  }
  const text = included.length
    ? JSON.stringify({
        olderTurnExtracts: older.reverse(),
        recentTurns: recent.reverse(),
      })
    : "";
  const stamps = [
    ...new Map(
      included.flatMap((t) => t.evidenceState).map((s) => [s.chunkId, s]),
    ).values(),
  ];
  return { text, stamps };
}
