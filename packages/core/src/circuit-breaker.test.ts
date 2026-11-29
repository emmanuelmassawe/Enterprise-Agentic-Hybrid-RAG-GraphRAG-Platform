import { describe, expect, it } from "vitest";
import { CircuitBreaker, guardedCall, type GuardedOutcome } from "./circuit-breaker.js";

/**
 * Circuit breaker (§15.2 rule 8, §16.2). The clock is injected, so every
 * transition is asserted at an exact millisecond rather than with sleeps — a
 * breaker that only works when you wait for a real timer cannot be tested in CI.
 */
function clock(start = 0): { now: () => number; advance: (ms: number) => void; t: () => number } {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, t: () => t };
}

const CONFIG = { failureThreshold: 3, coolDownMs: 1_000 };

describe("CircuitBreaker — closing and tripping", () => {
  it("allows calls while closed", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    expect(b.allow()).toBe(true);
    expect(b.allow()).toBe(true);
    expect(b.currentState).toBe("closed");
  });

  it("does not trip below the failure threshold", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    b.onFailure();
    b.onFailure();
    expect(b.currentState).toBe("closed");
    expect(b.allow()).toBe(true);
    expect(b.snapshot().trips).toBe(0);
  });

  it("trips on the Nth consecutive failure", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    b.onFailure();
    b.onFailure();
    b.onFailure();
    expect(b.currentState).toBe("open");
    expect(b.snapshot().trips).toBe(1);
    expect(b.snapshot().openedAt).toBe(0);
  });

  it("requires failures to be CONSECUTIVE — a success resets the count", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    b.onFailure();
    b.onFailure();
    b.onSuccess();
    b.onFailure();
    b.onFailure();
    // 4 failures total, but never 3 in a row.
    expect(b.currentState).toBe("closed");
    expect(b.snapshot().trips).toBe(0);
    b.onFailure();
    expect(b.currentState).toBe("open");
  });

  it("rejects a nonsense configuration instead of silently never tripping", () => {
    const c = clock();
    expect(() => new CircuitBreaker({ failureThreshold: 0, coolDownMs: 10 }, c.now)).toThrow(
      /failureThreshold/,
    );
    expect(() => new CircuitBreaker({ failureThreshold: 2, coolDownMs: -1 }, c.now)).toThrow(
      /coolDownMs/,
    );
    expect(() => new CircuitBreaker({ failureThreshold: Number.NaN, coolDownMs: 10 }, c.now)).toThrow(
      /failureThreshold/,
    );
  });
});

describe("CircuitBreaker — the cool-down window", () => {
  it("refuses calls for the whole window and counts each refusal as skipped", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    for (let i = 0; i < 3; i += 1) b.onFailure();

    // One millisecond short of the cool-down: still open. This is the assertion
    // that matters — without it a breaker that never re-probes looks identical
    // to one that re-probes too early in a coarse-grained test.
    c.advance(999);
    expect(b.allow()).toBe(false);
    expect(b.allow()).toBe(false);
    expect(b.currentState).toBe("open");
    expect(b.snapshot().skipped).toBe(2);
  });

  it("allows exactly one probe once the cool-down has elapsed", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    for (let i = 0; i < 3; i += 1) b.onFailure();

    c.advance(1_000);
    expect(b.allow()).toBe(true);
    expect(b.currentState).toBe("half_open");
    expect(b.snapshot().probes).toBe(1);

    // A second concurrent call must not also be let through: one probe measures
    // recovery latency, a flood re-creates the outage (§8.4 hot path).
    expect(b.allow()).toBe(false);
    expect(b.snapshot().skipped).toBe(1);
  });

  it("closes again after a successful probe", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    for (let i = 0; i < 3; i += 1) b.onFailure();
    c.advance(1_000);
    expect(b.allow()).toBe(true);
    b.onSuccess();
    expect(b.currentState).toBe("closed");
    expect(b.allow()).toBe(true);
    expect(b.snapshot().openedAt).toBeNull();
  });

  it("re-opens and restarts the cool-down when the probe fails", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    for (let i = 0; i < 3; i += 1) b.onFailure();

    c.advance(1_000);
    expect(b.allow()).toBe(true);
    b.onFailure();
    expect(b.currentState).toBe("open");
    expect(b.snapshot().trips).toBe(2);
    expect(b.snapshot().openedAt).toBe(1_000);

    // The window restarts from the failed probe, not from the original trip.
    c.advance(999);
    expect(b.allow()).toBe(false);
    c.advance(1);
    expect(b.allow()).toBe(true);
  });

  it("honours successThreshold: two healthy probes before closing", () => {
    const c = clock();
    const b = new CircuitBreaker(
      { ...CONFIG, successThreshold: 2, halfOpenProbes: 2 },
      c.now,
    );
    for (let i = 0; i < 3; i += 1) b.onFailure();

    c.advance(1_000);
    expect(b.allow()).toBe(true);
    expect(b.allow()).toBe(true);
    b.onSuccess();
    expect(b.currentState).toBe("half_open");
    b.onSuccess();
    expect(b.currentState).toBe("closed");
  });

  it("with coolDownMs 0 the very next call probes", () => {
    const c = clock();
    const b = new CircuitBreaker({ failureThreshold: 1, coolDownMs: 0 }, c.now);
    b.onFailure();
    expect(b.currentState).toBe("open");
    expect(b.allow()).toBe(true);
    expect(b.currentState).toBe("half_open");
  });

  it("ignores stale outcomes reported after a state change", () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    for (let i = 0; i < 3; i += 1) b.onFailure();
    // A call that was in flight when the breaker tripped reports late. It must
    // not close an open breaker (that would defeat the cool-down) nor double-count.
    b.onSuccess();
    expect(b.currentState).toBe("open");
    expect(b.snapshot().trips).toBe(1);
  });
});

describe("guardedCall — telling a skip apart from a timeout", () => {
  /** Minimal stand-in for apps/api's withTimeout; core injects it (§17 rule 1). */
  const withTimeout = async <T>(
    p: Promise<T>,
    _ms: number,
  ): Promise<{ ok: true; value: T } | { ok: false }> => {
    try {
      return { ok: true, value: await p };
    } catch {
      return { ok: false };
    }
  };

  it("returns ok and reports success to the breaker", async () => {
    const c = clock();
    const b = new CircuitBreaker(CONFIG, c.now);
    const out: GuardedOutcome<string> = await guardedCall({
      breaker: b,
      timeoutMs: 400,
      now: c.now,
      fn: async () => "graph-hits",
      withTimeout,
    });
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") expect(out.value).toBe("graph-hits");
    expect(b.currentState).toBe("closed");
  });

  it("counts a rejected call as a failure", async () => {
    const c = clock();
    const b = new CircuitBreaker({ failureThreshold: 1, coolDownMs: 100 }, c.now);
    const out = await guardedCall({
      breaker: b,
      timeoutMs: 400,
      now: c.now,
      fn: async (): Promise<string> => {
        throw new Error("neo4j unreachable");
      },
      withTimeout,
    });
    expect(out.kind).toBe("failed");
    expect(b.currentState).toBe("open");
  });

  it("does not call the dependency at all while open, and says so", async () => {
    const c = clock();
    const b = new CircuitBreaker({ failureThreshold: 1, coolDownMs: 1_000 }, c.now);
    b.onFailure();

    let attempted = 0;
    const out = await guardedCall({
      breaker: b,
      timeoutMs: 400,
      now: c.now,
      fn: async () => {
        attempted += 1;
        return "never";
      },
      withTimeout,
    });
    expect(out.kind).toBe("skipped");
    expect(attempted).toBe(0);
    // The whole point of §15.2 rule 8: a skipped call costs no timeout budget.
    if (out.kind === "skipped") expect(out.ms).toBe(0);
  });

  it("a timeout is a failure, not a skip — slowness is what trips the breaker", async () => {
    const c = clock();
    const b = new CircuitBreaker({ failureThreshold: 2, coolDownMs: 500 }, c.now);
    // Stands in for withTimeout declaring the budget exhausted.
    const timingOut = async <T>(_p: Promise<T>, _ms: number) => ({ ok: false as const });

    for (let i = 0; i < 2; i += 1) {
      const out = await guardedCall({
        breaker: b,
        timeoutMs: 400,
        now: c.now,
        fn: async () => "slow",
        withTimeout: timingOut,
      });
      expect(out.kind).toBe("failed");
    }
    expect(b.currentState).toBe("open");
    expect(b.snapshot().trips).toBe(1);
  });
});
