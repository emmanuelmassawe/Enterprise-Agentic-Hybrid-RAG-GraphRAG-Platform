import {
  backoffDelayMs,
  emptyBucket,
  retryAfterMs,
  splitQuota,
  tryConsume,
  type BucketState,
  type QuotaLimits,
} from "@platform/core";

/**
 * Quota governor (agent.md §13.2): per-model token buckets (RPM/TPM/RPD) with
 * exponential backoff + jitter on 429, honouring `Retry-After`.
 *
 * v1 uses the static split: the api Worker enforces `INTERACTIVE_SHARE` of the
 * Gemini project quota and `ingest-worker` enforces `INGEST_SHARE`. State is
 * per isolate (a Durable Object lease is the documented upgrade path).
 */

export interface QuotaGovernorConfig {
  limits: QuotaLimits;
  /** This process's share of the shared per-project quota (default 0.6). */
  share?: number;
  maxRetries?: number;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryableError {
  retryable: boolean;
  status?: number;
  retryAfterHeader?: string | null;
}

export class QuotaExhaustedError extends Error {
  constructor(
    readonly reason: "rpm" | "tpm" | "rpd",
    readonly retryAfterMs: number,
  ) {
    super(`quota exhausted: ${reason}`);
    this.name = "QuotaExhaustedError";
  }
}

export class QuotaGovernor {
  private state: BucketState;
  private readonly limits: QuotaLimits;
  private readonly maxRetries: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(config: QuotaGovernorConfig) {
    this.limits = splitQuota(config.limits, config.share ?? 0.6);
    this.maxRetries = config.maxRetries ?? 3;
    this.now = config.now ?? Date.now;
    this.random = config.random ?? Math.random;
    this.sleep =
      config.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.state = emptyBucket(this.now());
  }

  /** Reserve quota for one call without performing it. */
  reserve(params: {
    tokens: number;
  }): { ok: true } | { ok: false; reason: string; retryAfterMs: number } {
    const result = tryConsume(
      this.state,
      this.limits,
      { tokens: params.tokens },
      this.now(),
    );
    this.state = result.state;
    if (result.ok) return { ok: true };
    return {
      ok: false,
      reason: result.reason,
      retryAfterMs: result.retryAfterMs,
    };
  }

  /**
   * Run a provider call under quota control: reserve first, then retry
   * transient failures with jittered backoff. Non-retryable errors surface
   * immediately; quota exhaustion throws `QuotaExhaustedError` so callers can
   * degrade (§15.3) instead of failing the request.
   */
  async run<T>(
    params: {
      tokens: number;
      retry?: boolean;
      retryAfterHeader?: (error: unknown) => string | null;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    const reserved = this.reserve({ tokens: params.tokens });
    if (!reserved.ok) {
      throw new QuotaExhaustedError(
        reserved.reason as "rpm" | "tpm" | "rpd",
        reserved.retryAfterMs,
      );
    }

    let attempt = 0;
    for (;;) {
      try {
        return await fn();
      } catch (error) {
        const e = error as RetryableError;
        const retryable = e?.retryable === true || (e?.status ?? 0) === 429;
        if (!retryable || params.retry === false || attempt >= this.maxRetries)
          throw error;
        const header = params.retryAfterHeader
          ? params.retryAfterHeader(error)
          : null;
        const wait =
          retryAfterMs(header) ??
          backoffDelayMs(attempt, { random: this.random });
        attempt += 1;
        await this.sleep(wait);
      }
    }
  }

  /** Exposed for metrics: how much of this isolate's share is used. */
  snapshot(): { limits: QuotaLimits; state: BucketState } {
    return { limits: this.limits, state: { ...this.state } };
  }
}
