import {
  clampQuery,
  queryEmbeddingKey,
  type StepEstimate,
} from "@platform/core";
import type { ApiDeps } from "../../deps.js";
import type { EmbeddingProvider, TenantScope } from "../../ports/index.js";
import type { RequestMeter } from "../metering/meter.js";
import { agentDeadline } from "./run.js";

/** Accounting/policy failures are fatal, never dependency-degradation signals. */
export class EmbeddingAccountingFailure extends Error {}
type Context = {
  signal: AbortSignal;
  reserve: (estimate: StepEstimate) => void;
};

/** Per-run single flight. Speculation embeds ONLY the already-guarded user query,
 * not model-selected tool arguments, documents or memory. No datastore read or
 * tool dispatch is authorized here. Both unused and failed calls are metered.
 * Reusing a failed promise avoids an invisible paid retry during retrieval.
 */
export function createRunEmbedding(
  deps: ApiDeps,
  scope: TenantScope,
  runId: string,
  meter: RequestMeter,
  lifecycle: { closed: () => boolean; track: (work: Promise<unknown>) => void },
) {
  const calls = new Map<string, ReturnType<EmbeddingProvider["embed"]>>();
  const record = (call: Parameters<RequestMeter["record"]>[0]) => {
    try {
      meter.record(call);
    } catch {
      throw new EmbeddingAccountingFailure("embedding_meter_failed");
    }
  };
  const embed = (
    context: Context,
    texts: readonly string[],
    task: Parameters<EmbeddingProvider["embed"]>[1],
  ) => {
    if (lifecycle.closed() || context.signal.aborted)
      return Promise.reject(new Error("retrieval_cancelled"));
    const key = JSON.stringify([task, texts]);
    const existing = calls.get(key);
    if (existing) return existing;
    const work = (async () => {
      const { provider, model } = deps.embeddings.space;
      const inputTokens =
        new TextEncoder().encode(texts.join("\n")).length +
        deps.policies.agent.execution.inputOverheadTokens;
      const rate = deps.prices.microUsdPerUnit(provider, model, "input_tokens");
      if (rate === undefined || !Number.isFinite(rate) || rate < 0)
        throw new EmbeddingAccountingFailure("retrieval_price_missing");
      try {
        context.reserve({
          llmCalls: 0,
          inputTokens,
          toolCalls: 0,
          costMicroUsd: Math.ceil(rate * inputTokens),
        });
      } catch {
        throw new EmbeddingAccountingFailure("embedding_budget_denied");
      }
      let measured = false;
      try {
        const result = await agentDeadline(
          context.signal,
          deps.policies.retrieval.timeouts.embedMs,
          (signal) =>
            deps.embeddings.embed(texts, task, {
              signal,
              retry: false,
              timeoutMs: deps.policies.retrieval.timeouts.embedMs,
            }),
        );
        if (
          !Number.isSafeInteger(result.usage.tokens) ||
          result.usage.tokens < 0
        )
          throw new EmbeddingAccountingFailure("invalid_embedding_usage");
        record({
          kind: "embedding",
          provider,
          model,
          inputTokens: result.usage.tokens,
          cached: result.usage.cached,
          subjectId: runId,
          meta: { task, usageEstimated: result.usage.estimated ?? false },
        });
        measured = true;
        if (result.usage.tokens > inputTokens)
          throw new EmbeddingAccountingFailure("provider_exceeded_reservation");
        return result;
      } catch (error) {
        if (!measured)
          record({
            kind: "embedding",
            provider,
            model,
            inputTokens,
            subjectId: runId,
            meta: { task, usageEstimated: true, outcome: "unconfirmed" },
          });
        throw error;
      }
    })();
    calls.set(key, work);
    lifecycle.track(work);
    return work;
  };
  return {
    embed,
    async prepare(query: string, context: Context) {
      if (lifecycle.closed() || context.signal.aborted)
        throw new Error("retrieval_cancelled");
      const normalized = clampQuery(query);
      const key = await queryEmbeddingKey({
        tenantId: scope.tenantId,
        embeddingSpace: `${deps.embeddings.space.provider}:${deps.embeddings.space.model}:${deps.embeddings.space.dims}`,
        normalizedQuery: normalized,
      });
      // Read only the tenant query-vector cache; no document/ACL bypass. Cache
      // hits are counted by search when actually consumed, not speculatively.
      const cached = await agentDeadline(
        context.signal,
        deps.policies.retrieval.timeouts.embedMs,
        () => deps.cache.getJson<number[]>(key),
      );
      if (cached) return;
      try {
        await embed(context, [normalized], "RETRIEVAL_QUERY");
      } catch (error) {
        if (
          error instanceof EmbeddingAccountingFailure ||
          context.signal.aborted
        )
          throw error;
        // Search may still use BM25. Its failed vector channel records the
        // degradation only if this query is actually used for retrieval.
      }
    },
  };
}
