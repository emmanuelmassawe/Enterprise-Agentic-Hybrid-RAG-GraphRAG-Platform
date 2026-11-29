/**
 * Quota governor math (agent.md §13.2, §14.7).
 *
 * Pure: the clock and the RNG are injected so tests are deterministic and the
 * module has no I/O. Each side (api Worker, ingest-worker) enforces its own
 * bucket from the static split (`INTERACTIVE_SHARE` / `INGEST_SHARE`); quotas
 * are per Gemini project, so the two must not double-spend the same allowance.
 */

export interface QuotaLimits {
  /** Requests per minute. */
  rpm: number;
  /** Tokens per minute. */
  tpm: number;
  /** Requests per day. */
  rpd: number;
}

export interface BucketState {
  /** Start of the current minute window (epoch ms). */
  minuteStart: number;
  requestsThisMinute: number;
  tokensThisMinute: number;
  /** UTC day string (YYYY-MM-DD) the daily counter belongs to. */
  day: string;
  requestsToday: number;
}

export interface ConsumeRequest {
  tokens: number;
}

export type ConsumeResult =
  | { ok: true; state: BucketState }
  | { ok: false; state: BucketState; reason: "rpm" | "tpm" | "rpd"; retryAfterMs: number };

export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function emptyBucket(nowMs: number): BucketState {
  return {
    minuteStart: Math.floor(nowMs / 60_000) * 60_000,
    requestsThisMinute: 0,
    tokensThisMinute: 0,
    day: utcDay(nowMs),
    requestsToday: 0,
  };
}

/** Reset expired windows, then try to reserve one call's worth of quota. */
export function tryConsume(
  state: BucketState,
  limits: QuotaLimits,
  req: ConsumeRequest,
  nowMs: number,
): ConsumeResult {
  let next: BucketState = { ...state };
  const minuteStart = Math.floor(nowMs / 60_000) * 60_000;
  if (minuteStart !== next.minuteStart) {
    next = { ...next, minuteStart, requestsThisMinute: 0, tokensThisMinute: 0 };
  }
  const day = utcDay(nowMs);
  if (day !== next.day) {
    next = { ...next, day, requestsToday: 0 };
  }

  if (next.requestsThisMinute + 1 > limits.rpm) {
    return {
      ok: false,
      state: next,
      reason: "rpm",
      retryAfterMs: Math.max(0, next.minuteStart + 60_000 - nowMs),
    };
  }
  if (next.requestsToday + 1 > limits.rpd) {
    // Daily exhaustion: no useful retry window inside the process — callers
    // degrade (§13.2) rather than spin. Report the rest of the UTC day.
    const endOfDay = Date.parse(`${day}T23:59:59Z`) + 1000;
    return { ok: false, state: next, reason: "rpd", retryAfterMs: Math.max(0, endOfDay - nowMs) };
  }
  if (next.tokensThisMinute + req.tokens > limits.tpm) {
    return {
      ok: false,
      state: next,
      reason: "tpm",
      retryAfterMs: Math.max(0, next.minuteStart + 60_000 - nowMs),
    };
  }

  next = {
    ...next,
    requestsThisMinute: next.requestsThisMinute + 1,
    tokensThisMinute: next.tokensThisMinute + req.tokens,
    requestsToday: next.requestsToday + 1,
  };
  return { ok: true, state: next };
}

/**
 * Exponential backoff with full jitter (§13.2). `attempt` is 0-based.
 * Deterministic when `random` is injected.
 */
export function backoffDelayMs(
  attempt: number,
  opts: { baseMs?: number; maxMs?: number; random?: () => number } = {},
): number {
  const base = opts.baseMs ?? 500;
  const max = opts.maxMs ?? 30_000;
  const random = opts.random ?? Math.random;
  const capped = Math.min(max, base * 2 ** Math.max(0, attempt));
  return Math.round(random() * capped);
}

/** Honour a provider `Retry-After` header (seconds or HTTP-date). */
export function retryAfterMs(header: string | null, nowMs = Date.now()): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return null;
}

/** Static split of a shared per-project quota (§13.2 v1 approach). */
export function splitQuota(limits: QuotaLimits, share: number): QuotaLimits {
  const s = Math.min(1, Math.max(0, share));
  return {
    rpm: Math.floor(limits.rpm * s),
    tpm: Math.floor(limits.tpm * s),
    rpd: Math.floor(limits.rpd * s),
  };
}
