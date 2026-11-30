import { principalKeys } from "@platform/core";
import type { ApiDeps } from "../../deps.js";
import type {
  EmbeddingProvider,
  LlmProvider,
  Reranker,
  TenantScope,
} from "../../ports/index.js";
import {
  DEFAULT_RERANK_MODEL,
  GeminiListwiseReranker,
} from "../../adapters/reranker.js";
import { search } from "../retrieval/search.js";
import type { RequestMeter } from "../metering/meter.js";
import { agentDeadline } from "./run.js";
import type { AgentRetrieval } from "./types.js";

/** Production retrieval seam: reuse the Phase-2 search pipeline but intercept
 * EACH paid operation before dispatch. No provider retries are hidden inside a
 * reserved agent step. Text hydration is still tenant/ACL-filtered in Neon.
 */
export function createAgentRetrieval(
  deps: ApiDeps,
  scope: TenantScope,
  runId: string,
  meter: RequestMeter,
): AgentRetrieval {
  const policy = deps.policies.agent;
  const hydrator = deps.backend.hydrator.forTenant(scope);
  const keys = principalKeys({ userId: scope.userId, roles: scope.roles });
  const hydrate = (
    hits: Array<{ id: string; score: number; channels: string[] }>,
  ) =>
    hydrator.hydrate({
      hits,
      principalKeys: keys,
      includeQuarantined: false,
      snippetChars: 0,
      textChars: policy.prompts.maxUntrustedCharsPerChunk,
    });
  const activePaid: Promise<unknown>[] = [];
  let closed = false;
  return {
    async settlePaidCalls() {
      closed = true;
      await Promise.allSettled(activePaid);
    },
    async retrieve(params) {
      if (closed || params.signal.aborted)
        throw new Error("retrieval_cancelled");
      let fatal: unknown;
      const pending: Promise<unknown>[] = [];
      const calibratedScores = new Map<string, number>();
      const boundTokens = (text: string) =>
        new TextEncoder().encode(text).length +
        policy.execution.inputOverheadTokens;
      function reserve(
        kind: "llm" | "embedding" | "rerank",
        provider: string,
        model: string,
        inputTokens: number,
        outputTokens = 0,
      ) {
        if (closed || params.signal.aborted || fatal)
          throw new Error("retrieval_cancelled");
        const inputRate = deps.prices.microUsdPerUnit(
          provider,
          model,
          "input_tokens",
        );
        const outputRate = outputTokens
          ? deps.prices.microUsdPerUnit(provider, model, "output_tokens")
          : 0;
        if (
          inputRate === undefined ||
          outputRate === undefined ||
          !Number.isFinite(inputRate) ||
          !Number.isFinite(outputRate) ||
          inputRate < 0 ||
          outputRate < 0
        ) {
          fatal = new Error("retrieval_price_missing");
          throw fatal;
        }
        try {
          params.reserve({
            llmCalls: kind === "llm" ? 1 : 0,
            inputTokens,
            toolCalls: 0,
            costMicroUsd: Math.ceil(
              inputRate * inputTokens + outputRate * outputTokens,
            ),
          });
        } catch (error) {
          fatal = error;
          throw error;
        }
      }
      function track<T>(promise: Promise<T>): Promise<T> {
        pending.push(promise);
        activePaid.push(promise);
        return promise;
      }
      const embeddings: EmbeddingProvider = {
        space: deps.embeddings.space,
        embed: (texts, task) =>
          track(
            (async () => {
              const model = deps.embeddings.space.model;
              const inputTokens = boundTokens(texts.join("\n"));
              reserve("embedding", "google", model, inputTokens);
              let measured = false;
              try {
                const result = await agentDeadline(
                  params.signal,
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
                ) {
                  fatal = new Error("invalid_embedding_usage");
                  throw fatal;
                }
                meter.record({
                  kind: "embedding",
                  provider: "google",
                  model,
                  inputTokens: result.usage.tokens,
                  cached: result.usage.cached,
                  subjectId: runId,
                  meta: {
                    task,
                    usageEstimated: result.usage.estimated ?? false,
                  },
                });
                measured = true;
                if (result.usage.tokens > inputTokens) {
                  fatal = new Error("provider_exceeded_reservation");
                  throw fatal;
                }
                return result;
              } catch (error) {
                if (!measured)
                  meter.record({
                    kind: "embedding",
                    provider: "google",
                    model,
                    inputTokens,
                    subjectId: runId,
                    meta: {
                      task,
                      usageEstimated: true,
                      outcome: "unconfirmed",
                    },
                  });
                throw error;
              }
            })(),
          ),
      };
      const budgetedLlm: LlmProvider = {
        generate: (req) =>
          track(
            (async () => {
              const inputTokens = boundTokens((req.system ?? "") + req.prompt);
              const outputTokens = policy.execution.controlOutputTokens;
              reserve("llm", "google", req.model, inputTokens, outputTokens);
              let measured = false;
              try {
                const result = await agentDeadline(
                  params.signal,
                  req.timeoutMs ?? deps.policies.retrieval.timeouts.rerankMs,
                  (signal) =>
                    deps.llm.generate({
                      ...req,
                      maxOutputTokens: outputTokens,
                      signal,
                      retry: false,
                    }),
                );
                if (
                  !Number.isSafeInteger(result.inputTokens) ||
                  !Number.isSafeInteger(result.outputTokens) ||
                  result.inputTokens < 0 ||
                  result.outputTokens < 0
                ) {
                  fatal = new Error("invalid_rerank_usage");
                  throw fatal;
                }
                meter.record({
                  kind: "llm",
                  provider: "google",
                  model: req.model,
                  inputTokens: result.inputTokens,
                  outputTokens: result.outputTokens,
                  cached: result.cached,
                  subjectId: runId,
                  meta: {
                    stage: "rerank",
                    usageEstimated: result.usageEstimated ?? false,
                  },
                });
                measured = true;
                if (
                  result.inputTokens > inputTokens ||
                  result.outputTokens > outputTokens
                ) {
                  fatal = new Error("provider_exceeded_reservation");
                  throw fatal;
                }
                return result;
              } catch (error) {
                if (!measured)
                  meter.record({
                    kind: "llm",
                    provider: "google",
                    model: req.model,
                    inputTokens,
                    outputTokens,
                    subjectId: runId,
                    meta: {
                      stage: "rerank",
                      usageEstimated: true,
                      outcome: "unconfirmed",
                    },
                  });
                throw error;
              }
            })(),
          ),
      };
      let reranker: Reranker | undefined = deps.reranker;
      if (reranker?.adapter === "gemini_listwise") {
        if (!deps.env.RERANK_MODEL) throw new Error("missing_listwise_model");
        reranker = new GeminiListwiseReranker(budgetedLlm, {
          model: deps.env.RERANK_MODEL,
          maxOutputTokens: policy.execution.controlOutputTokens,
        });
      } else if (reranker?.adapter === "workers_ai") {
        const inner = reranker;
        reranker = {
          adapter: inner.adapter,
          rerank: (request) =>
            track(
              (async () => {
                const model = deps.env.RERANK_MODEL ?? DEFAULT_RERANK_MODEL;
                const inputTokens = boundTokens(
                  request.query +
                    request.candidates.map((c) => c.text).join("\n"),
                );
                reserve("rerank", "cloudflare-workers-ai", model, inputTokens);
                let measured = false;
                try {
                  const result = await agentDeadline(
                    params.signal,
                    request.timeoutMs,
                    () => inner.rerank(request),
                  );
                  if (result.usage) {
                    if (
                      !Number.isSafeInteger(result.usage.inputTokens) ||
                      result.usage.inputTokens < 0
                    ) {
                      fatal = new Error("invalid_rerank_usage");
                      throw fatal;
                    }
                    meter.record({
                      kind: "rerank",
                      provider: "cloudflare-workers-ai",
                      model,
                      inputTokens: result.usage.inputTokens,
                      cached: result.usage.cached,
                      subjectId: runId,
                      meta: { usageEstimated: false },
                    });
                  } else {
                    fatal = new Error("missing_paid_rerank_usage");
                    throw fatal;
                  }
                  measured = true;
                  if (result.usage.inputTokens > inputTokens) {
                    fatal = new Error("provider_exceeded_reservation");
                    throw fatal;
                  }
                  for (const score of result.scores)
                    calibratedScores.set(score.id, score.score);
                  return result;
                } catch (error) {
                  if (!measured)
                    meter.record({
                      kind: "rerank",
                      provider: "cloudflare-workers-ai",
                      model,
                      inputTokens,
                      subjectId: runId,
                      meta: { usageEstimated: true, outcome: "unconfirmed" },
                    });
                  throw error;
                }
              })(),
            ),
        };
      }
      try {
        const result = await search(
          {
            vector: deps.backend.vector.forTenant(scope),
            lexical: deps.backend.lexical.forTenant(scope),
            hydrator,
            documents: deps.backend.documents.forTenant(scope),
            embeddings,
            cache: deps.cache,
            policy: deps.policies.retrieval,
            // Paid wrappers meter immediately, including failures/late completions.
            // Preserve only cache-hit records from search to avoid double billing.
            meter: {
              record: (call) =>
                call.cached
                  ? meter.record({ ...call, subjectId: runId })
                  : undefined,
            },
            reranker,
            graph:
              params.allowGraph === false
                ? undefined
                : deps.backend.graph?.forTenant(scope),
            entityLinker:
              params.allowGraph === false
                ? undefined
                : deps.backend.entities?.forTenant(scope),
            graphBreaker: deps.graphBreaker,
            rerankBreaker: deps.rerankBreaker,
          },
          scope,
          {
            query: params.query,
            filters: params.filters
              ? { ...params.filters, includeQuarantined: false }
              : undefined,
            route: params.route,
            topK: policy.execution.maxEvidenceChunks,
            includeSnippets: false,
          },
        );
        // Search deadlines may drop a provider before its wrapper settles. Wait
        // for bounded wrapper accounting BEFORE any queue flush/final answer.
        await Promise.allSettled(pending);
        if (fatal || params.signal.aborted)
          throw fatal ?? new Error("retrieval_cancelled");
        const chunks = await hydrate(
          result.hits.map((h) => ({
            id: h.chunkId,
            score: h.score,
            channels: h.channels,
          })),
        );
        const first = result.hits[0];
        return {
          chunks,
          degraded: result.degraded,
          ...(first && calibratedScores.has(first.chunkId)
            ? { calibratedScore: calibratedScores.get(first.chunkId) }
            : {}),
        };
      } finally {
        await Promise.allSettled(pending);
      }
    },
    async reauthorize(citations, signal) {
      if (signal.aborted) throw new Error("retrieval_cancelled");
      return hydrate(
        citations.map((c) => ({ id: c.chunkId, score: 0, channels: [] })),
      );
    },
  };
}
