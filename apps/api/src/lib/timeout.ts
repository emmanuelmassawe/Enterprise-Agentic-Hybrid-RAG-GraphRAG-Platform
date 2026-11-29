/**
 * Timeout helper (agent.md §8.1: every step has a timeout AND a fallback;
 * §17 rule 6: explicit budgets/timeouts everywhere).
 *
 * Returns `{ ok: false, timedOut: true }` instead of throwing so callers can
 * drop a channel and degrade (§15.3) rather than fail the whole request.
 */

export type TimeoutResult<T> =
  | { ok: true; value: T; timedOut: false }
  | { ok: false; timedOut: boolean; error?: unknown };

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<TimeoutResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(timeoutMs)), timeoutMs);
    });
    const value = await Promise.race([promise, timeout]);
    return { ok: true, value, timedOut: false };
  } catch (error) {
    return {
      ok: false,
      timedOut: error instanceof TimeoutError,
      error,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class TimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`step exceeded ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}
