import { describe, expect, it } from "vitest";
import {
  mergeVerdicts,
  redactText,
  runGuards,
  type Guard,
  type GuardContext,
  type GuardEvent,
  type GuardPolicy,
  type GuardResult,
  type Verdict,
} from "./index.js";

const policy = (
  id: string,
  tier: 0 | 1 | 2 = 0,
  action: Verdict = "block",
  failOpen = false,
): GuardPolicy => ({ id, stage: "input", tier, action, failOpen });
const result = (verdict: Verdict = "allow"): GuardResult => ({
  verdict,
  reasons: ["test_result"],
  latencyMs: 999,
});
const guard = (
  p: GuardPolicy,
  run: Guard["run"] = async () => result(),
): Guard => ({ id: p.id, stage: p.stage, tier: p.tier, run });
async function batch(
  policies: GuardPolicy[],
  guards: Guard[],
  selected: string[] = [],
) {
  const recorded: GuardEvent[] = [];
  let clock = 0;
  const outcome = await runGuards({
    stage: "input",
    context: { text: "top secret!", metadata: {} },
    policies,
    guards,
    selectedExpensiveIds: new Set(selected),
    now: () => clock++,
    record: async (e) => {
      recorded.push(e);
    },
  });
  return { ...outcome, recorded };
}

describe("guard execution", () => {
  it("merges by block > escalate > redact > flag > allow independently of order", () => {
    expect(mergeVerdicts([])).toBe("allow");
    expect(mergeVerdicts(["flag", "redact", "allow"])).toBe("redact");
    expect(mergeVerdicts(["redact", "escalate", "block"])).toBe("block");
    expect(mergeVerdicts(["block", "escalate", "allow"])).toBe("block");
  });
  it("runs tier zero sequentially and passes forward redacted text", async () => {
    const a = policy("a", 0, "redact");
    const b = policy("b");
    const seen: string[] = [];
    const outcome = await batch(
      [a, b],
      [
        guard(a, async (ctx) => {
          seen.push(ctx.text);
          return {
            ...result("redact"),
            redactions: [{ start: 4, end: 10, replacement: "[hidden]" }],
          };
        }),
        guard(b, async (ctx) => {
          seen.push(ctx.text);
          return result();
        }),
      ],
    );
    expect(seen).toEqual(["top secret!", "top [hidden]!"]);
    expect(outcome.text).toBe("top [hidden]!");
    expect(outcome.verdict).toBe("redact");
    expect(outcome.recorded).toEqual(outcome.events);
    expect(outcome.events.every((e) => e.latencyMs !== 999)).toBe(true);
    expect(JSON.stringify(outcome.events)).not.toContain("secret");
  });
  it("starts selected tier one/two in parallel, skips others", async () => {
    const a = policy("a", 1),
      b = policy("b", 2),
      c = policy("c", 1);
    const started: string[] = [];
    let release: (() => void) | undefined;
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = (id: string) => async () => {
      started.push(id);
      if (started.length === 2) release?.();
      await bothStarted;
      return result();
    };
    const outcome = await batch(
      [a, b, c],
      [guard(a, run("a")), guard(b, run("b"))],
      ["a", "b"],
    );
    expect(started).toEqual(["a", "b"]);
    expect(outcome.skipped).toEqual(["c"]);
  });
  it("short-circuits on block with no text release", async () => {
    const a = policy("a"),
      b = policy("b");
    const outcome = await batch(
      [a, b],
      [guard(a, async () => result("block"))],
    );
    expect(outcome.verdict).toBe("block");
    expect(outcome.text).toBe("");
    expect(outcome.skipped).toEqual(["b"]);
  });
  it("does not let escalation hide a later block", async () => {
    const a = policy("a", 0, "escalate"),
      b = policy("b");
    const escalated = await batch(
      [a],
      [guard(a, async () => result("escalate"))],
    );
    expect(escalated.verdict).toBe("escalate");
    expect(escalated.text).toBe("");
    const blocked = await batch(
      [a, b],
      [
        guard(a, async () => result("escalate")),
        guard(b, async () => result("block")),
      ],
    );
    expect(blocked.verdict).toBe("block");
    expect(blocked.events).toHaveLength(2);
  });
  it("applies configured action without downgrading a stronger detection", async () => {
    const a = policy("a", 0, "block");
    expect(
      (await batch([a], [guard(a, async () => result("flag"))])).verdict,
    ).toBe("block");
    const b = policy("b", 0, "flag");
    expect(
      (await batch([b], [guard(b, async () => result("block"))])).verdict,
    ).toBe("block");
    expect((await batch([a], [guard(a)])).verdict).toBe("allow");
  });
  it.each([false, true])(
    "handles failures with failOpen=%s and no exception text",
    async (failOpen) => {
      const p = policy("a", 0, "flag", failOpen);
      const outcome = await batch(
        [p],
        [
          guard(p, async () => {
            throw new Error("private secret from provider");
          }),
        ],
      );
      expect(outcome.verdict).toBe(failOpen ? "flag" : "block");
      expect(JSON.stringify(outcome.events)).not.toContain("private");
      const e = policy("e", 0, "escalate", false);
      expect(
        (
          await batch(
            [e],
            [
              guard(e, async () => {
                throw Error();
              }),
            ],
          )
        ).verdict,
      ).toBe("escalate");
    },
  );
  it("fails closed for missing or mismatched implementations, even if fail-open", async () => {
    const p = policy("a", 0, "flag", true);
    expect((await batch([p], [])).verdict).toBe("block");
    expect((await batch([p], [{ ...guard(p), tier: 1 }])).verdict).toBe(
      "block",
    );
  });
  it.each([
    null,
    { ...result(), verdict: "toString" },
    { ...result(), reasons: ["raw secret here"] },
    { ...result(), score: NaN },
    { ...result("redact"), redactions: [] },
    {
      ...result("redact"),
      redactions: [{ start: -1, end: 4, replacement: "x" }],
    },
  ])("rejects malformed result %#", async (malformed) => {
    const p = policy("a", 0, "flag", true);
    const outcome = await batch(
      [p],
      [guard(p, async () => malformed as GuardResult)],
    );
    expect(outcome.verdict).toBe("block");
    expect(outcome.events[0]?.reasons).toEqual(["invalid_guard_result"]);
  });
  it("fails closed on incompatible parallel redactions and records the conflict", async () => {
    const a = policy("a", 1, "redact"),
      b = policy("b", 2, "redact");
    const redact = async () => ({
      ...result("redact"),
      redactions: [{ start: 0, end: 3, replacement: "x" }],
    });
    const outcome = await batch(
      [a, b],
      [guard(a, redact), guard(b, redact)],
      ["a", "b"],
    );
    expect(outcome.verdict).toBe("block");
    expect(outcome.text).toBe("");
    expect(outcome.recorded.at(-1)?.guardId).toBe("redaction-merge");
  });
  it("cannot return an answer when the audit sink fails", async () => {
    const p = policy("a");
    await expect(
      runGuards({
        stage: "input",
        context: { text: "secret", metadata: {} },
        policies: [p],
        guards: [guard(p)],
        selectedExpensiveIds: new Set(),
        now: () => 0,
        record: async () => {
          throw Error("storage unavailable");
        },
      }),
    ).rejects.toThrow("storage unavailable");
  });
  it("rejects duplicate registry/policy IDs", async () => {
    const p = policy("a");
    await expect(batch([p, p], [guard(p)])).rejects.toThrow(
      "duplicate_guard_id",
    );
    await expect(batch([p], [guard(p), guard(p)])).rejects.toThrow(
      "duplicate_guard_id",
    );
  });
  it("scopes execution to the requested stage", async () => {
    const p = { ...policy("a"), stage: "output" as const };
    expect((await batch([p], [])).events).toEqual([]);
  });
  it("provides a frozen text/context shell", async () => {
    const p = policy("a");
    const outcome = await batch(
      [p],
      [
        guard(p, async (ctx) => {
          (ctx as GuardContext).text = "mutated";
          return result();
        }),
      ],
    );
    expect(outcome.verdict).toBe("block");
  });
});

describe("redaction composition", () => {
  it("sorts and applies disjoint spans", () => {
    expect(
      redactText("abc def", [
        { start: 4, end: 7, replacement: "y" },
        { start: 0, end: 3, replacement: "x" },
      ]),
    ).toBe("x y");
  });
  it("rejects overlap, fractions and out-of-range spans", () => {
    for (const spans of [
      [
        { start: 0, end: 3, replacement: "x" },
        { start: 2, end: 4, replacement: "y" },
      ],
      [{ start: 0.5, end: 3, replacement: "x" }],
      [{ start: 0, end: 10, replacement: "x" }],
    ])
      expect(() => redactText("abcd", spans)).toThrow("invalid_redaction");
  });
});

it("measures Tier-0 as a whole batch, excluding classifiers and avoiding per-guard rounding loss", async () => {
  let clock = 0;
  let measured = -1;
  const cheap = [policy("cheap-a"), policy("cheap-b"), policy("cheap-c")];
  const costly = policy("classifier", 1);
  await runGuards({
    stage: "input",
    context: { text: "synthetic", metadata: {} },
    policies: [...cheap, costly],
    guards: [
      ...cheap.map((p) =>
        guard(p, async () => {
          clock += 0.4;
          return result();
        }),
      ),
      guard(costly, async () => {
        clock += 100;
        return result();
      }),
    ],
    selectedExpensiveIds: new Set([costly.id]),
    now: () => clock,
    record: async () => {},
    recordTier0Timing: (ms) => {
      measured = ms;
    },
  });
  expect(measured).toBeCloseTo(1.2, 8);
  expect(clock).toBeCloseTo(101.2, 8);
});
