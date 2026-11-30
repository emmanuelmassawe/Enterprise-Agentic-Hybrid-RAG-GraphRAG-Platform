import type { EmbeddingTask } from "@platform/contracts";
import {
  assertFreeTierDataAllowed,
  type FreeTierCheck,
} from "../guards/free-tier.js";
import { estimateTokens, GeminiError } from "./gemini.js";
import type { QuotaGovernor } from "../quota-governor.js";
import type {
  EmbeddingProvider,
  EmbeddingUsage,
  LlmProvider,
  LlmRequest,
  LlmResult,
  ProviderCallOptions,
} from "../ports/index.js";

/**
 * Provider decorators (agent.md §13.2, §13.3).
 *
 * Composition order matters: **guard → quota → provider**. The free-tier data
 * guard runs first so tenant data never reaches a provider on a free tier in
 * production, then the quota governor reserves budget, then the call happens
 * with retry/backoff on 429.
 */

function toCheck(env: FreeTierCheck): FreeTierCheck {
  return env;
}

export class GuardedEmbeddingProvider implements EmbeddingProvider {
  constructor(
    private readonly inner: EmbeddingProvider,
    private readonly check: Omit<FreeTierCheck, "containsTenantData">,
  ) {}

  get space(): EmbeddingProvider["space"] {
    return this.inner.space;
  }

  async embed(
    texts: readonly string[],
    task: EmbeddingTask,
    options?: ProviderCallOptions,
  ): Promise<{ vectors: number[][]; usage: EmbeddingUsage }> {
    // Queries and document chunks are tenant data by definition (§13.3).
    assertFreeTierDataAllowed(
      toCheck({ ...this.check, containsTenantData: true }),
    );
    return this.inner.embed(texts, task, options);
  }
}

export class GuardedLlmProvider implements LlmProvider {
  constructor(
    private readonly inner: LlmProvider,
    private readonly check: Omit<FreeTierCheck, "containsTenantData">,
  ) {}

  async generate(req: LlmRequest): Promise<LlmResult> {
    assertFreeTierDataAllowed(
      toCheck({ ...this.check, containsTenantData: true }),
    );
    return this.inner.generate(req);
  }
}

export class QuotaGovernedEmbeddingProvider implements EmbeddingProvider {
  constructor(
    private readonly inner: EmbeddingProvider,
    private readonly quota: QuotaGovernor,
  ) {}

  get space(): EmbeddingProvider["space"] {
    return this.inner.space;
  }

  async embed(
    texts: readonly string[],
    task: EmbeddingTask,
    options?: ProviderCallOptions,
  ): Promise<{ vectors: number[][]; usage: EmbeddingUsage }> {
    const tokens = texts.reduce((sum, t) => sum + estimateTokens(t), 0);
    return this.quota.run(
      {
        tokens,
        retry: options?.retry,
        retryAfterHeader: () => null, // Gemini 429s are handled by backoff+jitter
      },
      () => this.inner.embed(texts, task, options),
    );
  }
}

export class QuotaGovernedLlmProvider implements LlmProvider {
  constructor(
    private readonly inner: LlmProvider,
    private readonly quota: QuotaGovernor,
  ) {}

  async generate(req: LlmRequest): Promise<LlmResult> {
    const tokens = estimateTokens(req.prompt) + (req.maxOutputTokens ?? 512);
    return this.quota.run(
      { tokens, retry: req.retry, retryAfterHeader: () => null },
      () => this.inner.generate(req),
    );
  }
}

/** Translate a transport failure into the retryable flag the governor reads. */
export function isRetryableGeminiError(error: unknown): boolean {
  return error instanceof GeminiError && error.retryable;
}
