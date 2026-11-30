import { GeminiError, estimateTokens } from "./gemini-common.js";
export { GeminiError, estimateTokens } from "./gemini-common.js";
import { generateGeminiStream } from "./gemini-stream.js";
import type {
  EmbeddingProvider,
  EmbeddingUsage,
  LlmProvider,
  LlmRequest,
  LlmResult,
  ProviderCallOptions,
} from "../ports/index.js";
import type { EmbeddingTask } from "@platform/contracts";

/**
 * Gemini adapters behind the provider ports (agent.md §13.1), always through
 * the Cloudflare AI Gateway base URL (§5.2) so one place sees cache, spend
 * limits and analytics.
 *
 * Rules honored here:
 *   * domain code imports no vendor SDK — this is a thin typed REST client
 *   * model ids come from config, never hard-coded (§17 anti-patterns)
 *   * prompts and responses are never logged (§0.1 rule 7)
 *   * embeddings are Matryoshka-truncated to the configured dims and then
 *     L2-normalized (§6.1)
 *
 * Endpoint shapes follow the documented Gemini REST contract recorded in the
 * spec (§3.5, verified 2026-11-28). They are isolated in this one file: if a
 * live-docs check in the Phase 1 deploy shows drift, only this file changes.
 */

export type Fetch = typeof fetch;

export interface GeminiConfig {
  /** AI Gateway base, e.g. https://gateway.ai.cloudflare.com/v1/{acct}/{gw} */
  baseUrl: string;
  apiKey: string;
  embedModel: string;
  embedDims: number;
  taskDoc: EmbeddingTask;
  taskQuery: EmbeddingTask;
  /** Batch size from policies/ingestion.yaml (embedding.batchSize). */
  batchSize?: number;
  timeoutMs?: number;
  fetchImpl?: Fetch;
}

const EMBED_PATH = "google-ai/generative-language/v1beta/models";

function truncateAndNormalize(
  vector: readonly number[],
  dims: number,
): number[] {
  const truncated = vector.slice(0, dims);
  let sum = 0;
  for (const v of truncated) sum += v * v;
  const norm = Math.sqrt(sum);
  if (norm === 0) return truncated.map(() => 0);
  return truncated.map((v) => v / norm);
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly space: {
    provider: string;
    model: string;
    dims: number;
    taskDoc: string;
    taskQuery: string;
  };
  private readonly config: GeminiConfig;
  private readonly fetchImpl: Fetch;

  constructor(config: GeminiConfig) {
    this.config = config;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.space = {
      provider: "gemini",
      model: config.embedModel,
      dims: config.embedDims,
      taskDoc: config.taskDoc,
      taskQuery: config.taskQuery,
    };
  }

  async embed(
    texts: readonly string[],
    task: EmbeddingTask,
    options?: ProviderCallOptions,
  ): Promise<{ vectors: number[][]; usage: EmbeddingUsage }> {
    if (texts.length === 0) {
      return {
        vectors: [],
        usage: {
          provider: "gemini",
          model: this.config.embedModel,
          tokens: 0,
          cached: false,
        },
      };
    }
    const batchSize = this.config.batchSize ?? 64;
    const vectors: number[][] = [];
    let tokens = 0;

    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      tokens += batch.reduce((sum, t) => sum + estimateTokens(t), 0);
      const body = {
        requests: batch.map((text) => ({
          model: `models/${this.config.embedModel}`,
          taskType: task,
          contents: [{ parts: [{ text }] }],
          outputDimensionality: this.config.embedDims,
        })),
      };
      const res = await this.fetchImpl(
        `${this.config.baseUrl.replace(/\/$/, "")}/${EMBED_PATH}/${this.config.embedModel}:batchEmbedContents`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": this.config.apiKey,
          },
          body: JSON.stringify(body),
          signal: providerSignal(
            options?.signal,
            options?.timeoutMs ?? this.config.timeoutMs ?? 20_000,
          ),
        },
      );
      if (!res.ok) {
        // Never include the response body: it can echo prompt content (§12.4).
        throw new GeminiError(res.status, "embedding request failed");
      }
      const json = (await res.json().catch(() => {
        throw new GeminiError(502, "invalid provider JSON", false);
      })) as {
        embeddings?: Array<{ values?: number[] }>;
      };
      const embeddings = json.embeddings ?? [];
      if (embeddings.length !== batch.length) {
        throw new GeminiError(502, "embedding count mismatch");
      }
      for (const e of embeddings) {
        vectors.push(
          truncateAndNormalize(e.values ?? [], this.config.embedDims),
        );
      }
    }

    return {
      vectors,
      usage: {
        provider: "gemini",
        model: this.config.embedModel,
        tokens,
        cached: false,
        estimated: true,
      },
    };
  }
}

export class GeminiLlmProvider implements LlmProvider {
  constructor(
    private readonly config: Pick<
      GeminiConfig,
      "baseUrl" | "apiKey" | "timeoutMs" | "fetchImpl"
    >,
  ) {}

  async generate(req: LlmRequest): Promise<LlmResult> {
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const body: Record<string, unknown> = {
      contents: [{ role: "user", parts: [{ text: req.prompt }] }],
      generationConfig: {
        temperature: req.temperature ?? 0,
        ...(req.responseMimeType
          ? { responseMimeType: req.responseMimeType }
          : {}),
        ...(req.maxOutputTokens
          ? { maxOutputTokens: req.maxOutputTokens }
          : {}),
      },
    };
    if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };

    if (req.stream)
      return generateGeminiStream({
        req,
        body,
        fetchImpl,
        apiKey: this.config.apiKey,
        url: `${this.config.baseUrl.replace(/\/$/, "")}/${EMBED_PATH}/${req.model}:streamGenerateContent?alt=sse`,
        timeoutMs: req.timeoutMs ?? this.config.timeoutMs ?? 30000,
      });

    const res = await fetchImpl(
      `${this.config.baseUrl.replace(/\/$/, "")}/${EMBED_PATH}/${req.model}:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.config.apiKey,
        },
        body: JSON.stringify(body),
        signal: providerSignal(
          req.signal,
          req.timeoutMs ?? this.config.timeoutMs ?? 30_000,
        ),
      },
    );
    if (!res.ok) throw new GeminiError(res.status, "generate request failed");

    const json = (await res.json().catch(() => {
      throw new GeminiError(502, "invalid provider JSON", false);
    })) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
        finishReason?: string;
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
      };
    };
    const candidate = json.candidates?.[0];
    const text = (candidate?.content?.parts ?? [])
      .filter((p) => p.thought !== true)
      .map((p) => p.text ?? "")
      .join("");
    return {
      text,
      provider: "gemini",
      model: req.model,
      inputTokens:
        json.usageMetadata?.promptTokenCount ??
        estimateTokens((req.system ?? "") + req.prompt),
      usageEstimated:
        json.usageMetadata?.promptTokenCount === undefined ||
        json.usageMetadata?.candidatesTokenCount === undefined,
      outputTokens:
        (json.usageMetadata?.candidatesTokenCount ?? estimateTokens(text)) +
        (json.usageMetadata?.thoughtsTokenCount ?? 0),
      cached: false,
      finishReason: candidate?.finishReason ?? "unknown",
    };
  }
}

/** Propagate caller cancellation as well as the adapter deadline. */
function providerSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}
