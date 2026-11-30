/** Rough token estimate for metering when a provider reports none. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export class GeminiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly transportFailure = true,
  ) {
    super(message);
    this.name = "GeminiError";
  }

  /** Transient codes that the quota governor may retry (§13.2). */
  get retryable(): boolean {
    return this.transportFailure && (this.status === 429 || this.status >= 500);
  }
}
