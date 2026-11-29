/**
 * Circuit breaker (agent.md §15.2 rule 8, §16.2).
 *
 * §15.2: "Timeouts everywhere with defined fallbacks; circuit breakers so a slow
 * dependency is skipped for a cool-down window instead of repeatedly timing out."
 * §16.2: "circuit breakers on every outbound call (graph, Gemini, Workers AI,
 * Resend, Neon)."
 *
 * Without a breaker, a dependency that takes longer than its timeout makes every
 * request pay the FULL timeout before degrading — so a 400 ms graph outage turns
 * the §15.5 p95 < 800 ms budget into 400 ms of dead wait on every single query.
 * With one, the first `failureThreshold` requests pay it and the rest skip the
 * call immediately for `coolDownMs`, then a single probe checks recovery.
 *
 * Pure and clock-injected like the rest of this package (§17 rule 1, §18): no
 * timers, no I/O, no `setTimeout`. State only advances when the caller reports an
 * outcome, so a breaker is deterministic under test and safe to share across
 * requests in a Worker isolate.
 *
 * A breaker is per (dependency, tenant-agnostic) — it protects a latency budget,
 * not an authorization boundary. Tenant isolation stays in the adapters and RLS
 * (§12.3); a tripped breaker must never be observable as a different answer for
 * a different tenant, only as a recorded `degraded[]` step (§15.3).
 */

export type BreakerState = "closed" | "open" | "half_open";

export interface CircuitBreakerConfig {
  /** Consecutive failures that trip the breaker. Must be >= 1. */
  failureThreshold: number;
  /** How long the breaker stays open before it allows a probe (§15.2). */
  coolDownMs: number;
  /**
   * Consecutive successful probes required to close again. Defaults to 1: one
   * healthy call is enough evidence, and a dependency that flaps will re-trip on
   * the next failure anyway.
   */
  successThreshold?: number;
  /**
   * How many calls may be in flight while half-open. Defaults to 1 so a single
   * probe measures recovery latency instead of letting the whole fleet through
   * at once (thundering herd on a dependency that just came back).
   */
  halfOpenProbes?: number;
}

export interface CircuitBreakerSnapshot {
  state: BreakerState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  /** Epoch ms when the breaker last opened, or null if it never has. */
  openedAt: number | null;
  /** Calls refused because the breaker was open — the cool-down doing its job. */
  skipped: number;
  /** How many times the breaker has tripped (alert on a rising rate, §16.2). */
  trips: number;
  /** Successful calls made while half-open, for observability. */
  probes: number;
}

/**
 * A three-state breaker: `closed` (traffic flows) → `open` (traffic refused for
 * a cool-down window) → `half_open` (one probe decides) → back to either.
 */
export class CircuitBreaker {
  private state: BreakerState = "closed";
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private inFlightProbes = 0;
  private openedAt: number | null = null;
  private skipped = 0;
  private trips = 0;
  private probeCount = 0;

  private readonly failureThreshold: number;
  private readonly coolDownMs: number;
  private readonly successThreshold: number;
  private readonly halfOpenProbes: number;

  constructor(
    config: CircuitBreakerConfig,
    private readonly now: () => number,
  ) {
    if (!Number.isFinite(config.failureThreshold) || config.failureThreshold < 1) {
      throw new Error("CircuitBreaker: failureThreshold must be a finite number >= 1");
    }
    if (!Number.isFinite(config.coolDownMs) || config.coolDownMs < 0) {
      throw new Error("CircuitBreaker: coolDownMs must be a finite number >= 0");
    }
    this.failureThreshold = Math.floor(config.failureThreshold);
    this.coolDownMs = config.coolDownMs;
    this.successThreshold = Math.max(1, Math.floor(config.successThreshold ?? 1));
    this.halfOpenProbes = Math.max(1, Math.floor(config.halfOpenProbes ?? 1));
  }

  /**
   * May the caller attempt the dependency now?
   *
   * This is the only method that advances `open → half_open`, and it does so on
   * the caller's clock rather than a timer: nothing runs in the background, which
   * is what makes it safe inside a Worker isolate that may be frozen between
   * requests (§3.3 — no long-lived background threads).
   *
   * A `false` return means "skip the call and take the documented fallback" —
   * for the graph channel that is §15.3 step 1 (drop the channel) and a
   * `degraded: ["graph"]` entry, never a silent omission.
   */
  allow(): boolean {
    if (this.state === "closed") return true;

    if (this.state === "open") {
      const openedAt = this.openedAt ?? this.now();
      if (this.now() - openedAt < this.coolDownMs) {
        this.skipped += 1;
        return false;
      }
      // Cool-down elapsed: start probing.
      this.state = "half_open";
      this.consecutiveSuccesses = 0;
      this.inFlightProbes = 0;
    }

    if (this.inFlightProbes < this.halfOpenProbes) {
      this.inFlightProbes += 1;
      this.probeCount += 1;
      return true;
    }
    this.skipped += 1;
    return false;
  }

  /** Report a successful call. A timeout is NOT a success — see `onFailure`. */
  onSuccess(): void {
    if (this.state === "closed") {
      this.consecutiveFailures = 0;
      return;
    }
    if (this.state !== "half_open") return; // stale success for a call made before tripping

    this.inFlightProbes = Math.max(0, this.inFlightProbes - 1);
    this.consecutiveSuccesses += 1;
    if (this.consecutiveSuccesses >= this.successThreshold) {
      this.state = "closed";
      this.consecutiveFailures = 0;
      this.consecutiveSuccesses = 0;
      this.openedAt = null;
    }
  }

  /**
   * Report a failed call. Timeouts count as failures: §15.2's whole point is
   * that a *slow* dependency stops being retried, and slowness is only ever
   * observed as a timeout by the caller.
   */
  onFailure(): void {
    if (this.state === "open") return; // stale failure for a call made before tripping

    if (this.state === "half_open") {
      this.inFlightProbes = Math.max(0, this.inFlightProbes - 1);
      this.consecutiveSuccesses = 0;
      this.trip();
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) this.trip();
  }

  private trip(): void {
    this.state = "open";
    this.openedAt = this.now();
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.inFlightProbes = 0;
    this.trips += 1;
  }

  get currentState(): BreakerState {
    return this.state;
  }

  snapshot(): CircuitBreakerSnapshot {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      consecutiveSuccesses: this.consecutiveSuccesses,
      openedAt: this.openedAt,
      skipped: this.skipped,
      trips: this.trips,
      probes: this.probeCount,
    };
  }
}

/**
 * Run `fn` through a breaker with a timeout budget, returning a discriminable
 * result. Pure orchestration — `fn` and the clock are injected, so this is the
 * single place where "the dependency was slow" and "the breaker refused the
 * call" are told apart, which is what `degraded[]` reporting needs (§15.3).
 *
 * `skipped` is distinct from `failed`: a skip costs ~0 ms and is the breaker
 * working as designed, while a failure cost the full timeout. Latency dashboards
 * (§15.5) must not conflate them.
 */
export type GuardedOutcome<T> =
  | { kind: "ok"; value: T; ms: number }
  | { kind: "failed"; ms: number }
  | { kind: "skipped"; ms: number };

export async function guardedCall<T>(params: {
  breaker: CircuitBreaker;
  timeoutMs: number;
  now: () => number;
  /** Resolves to the value, or rejects/never-resolves on failure or timeout. */
  fn: () => Promise<T>;
  /** Race a timeout without depending on `AbortSignal.timeout` (§3.3 Workers). */
  withTimeout: (p: Promise<T>, ms: number) => Promise<{ ok: true; value: T } | { ok: false }>;
}): Promise<GuardedOutcome<T>> {
  const { breaker, timeoutMs, now, fn, withTimeout } = params;
  const started = now();

  if (!breaker.allow()) {
    return { kind: "skipped", ms: Math.max(0, Math.round(now() - started)) };
  }

  const result = await withTimeout(fn(), timeoutMs);
  const ms = Math.max(0, Math.round(now() - started));
  if (result.ok) {
    breaker.onSuccess();
    return { kind: "ok", value: result.value, ms };
  }
  breaker.onFailure();
  return { kind: "failed", ms };
}
