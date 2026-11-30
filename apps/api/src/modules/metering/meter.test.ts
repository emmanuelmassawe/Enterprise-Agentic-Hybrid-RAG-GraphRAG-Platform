import { describe, expect, it } from "vitest";
import { usageEventId } from "@platform/contracts";
import { EventsMessageSchema } from "@platform/contracts";
import { RequestMeter } from "./meter.js";
import { PolicyPriceBook } from "../../adapters/pricing.js";
import { loadPolicies } from "../../deps.js";
import { createWorld, scopeFor, TENANT_A } from "../../testing/fakes.js";
import { FakeEventPublisher } from "../../testing/fakes.js";

/**
 * Metering (agent.md §14.3, §4.6): one queue message per request, deterministic
 * event ids, frozen price snapshots, cached calls cost zero.
 */

const policies = loadPolicies();
const prices = new PolicyPriceBook(policies.prices);

function meterFor(world = createWorld()) {
  const scope = scopeFor();
  const publisher = new FakeEventPublisher(world);
  const meter = new RequestMeter(
    scope,
    prices,
    publisher,
    () => new Date(world.clock.now),
  );
  return { world, scope, meter };
}

describe("RequestMeter", () => {
  it("publishes exactly one events message per flush (§4.6)", async () => {
    const { world, meter } = meterFor();
    meter.record({
      kind: "embedding",
      model: "gemini-embedding-001",
      units: 1,
      subjectId: "req_1",
    });
    meter.record({
      kind: "llm",
      model: "gemini-2.5-flash",
      inputTokens: 100,
      subjectId: "req_1",
    });
    await meter.flush();
    await meter.flush(); // a second flush is a no-op
    expect(world.published).toHaveLength(1);
    expect(world.published[0]?.usageEvents).toHaveLength(2);
    // The message must satisfy the wire contract (it crosses a queue).
    expect(() => EventsMessageSchema.parse(world.published[0])).not.toThrow();
  });

  it("retries failed publication without losing collected events", async () => {
    let attempts = 0;
    const messages: unknown[] = [];
    const meter = new RequestMeter(scopeFor(), prices, {
      async publish(message) {
        messages.push(message);
        if (++attempts === 1) throw Error("queue unavailable");
      },
    });
    meter.record({
      kind: "llm",
      provider: "google",
      model: "gemini-3.1-flash-lite",
      inputTokens: 100,
      subjectId: "run",
    });
    await expect(meter.flush()).rejects.toThrow("queue unavailable");
    await meter.flush();
    expect(attempts).toBe(2);
    expect((messages[0] as { usageEvents: unknown[] }).usageEvents).toEqual(
      (messages[1] as { usageEvents: unknown[] }).usageEvents,
    );
    expect(await meter.flush()).toBeNull();
  });

  it("coalesces concurrent flushes into one publication", async () => {
    let release: (() => void) | undefined;
    const published = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    const meter = new RequestMeter(scopeFor(), prices, {
      async publish() {
        attempts++;
        await published;
      },
    });
    meter.record({ kind: "queue", units: 1, subjectId: "run" });
    const a = meter.flush(),
      b = meter.flush();
    release?.();
    await Promise.all([a, b]);
    expect(attempts).toBe(1);
  });

  it("publishes nothing when no paid call happened", async () => {
    const { world, meter } = meterFor();
    expect(await meter.flush()).toBeNull();
    expect(world.published).toHaveLength(0);
  });

  it("produces deterministic event ids so redelivery cannot double-count", () => {
    const a = meterFor();
    const b = meterFor();
    const call = {
      kind: "embedding" as const,
      model: "m",
      units: 1,
      subjectId: "req_1",
    };
    const first = a.meter.record(call);
    const second = b.meter.record(call);
    expect(first.eventId).toBe(second.eventId);
    expect(first.eventId).toBe(
      usageEventId({
        tenantId: TENANT_A,
        kind: "embedding",
        subjectId: "req_1",
        callIndex: 0,
      }),
    );
    // A second call in the same request gets a different index.
    const third = a.meter.record(call);
    expect(third.eventId).not.toBe(first.eventId);
  });

  it("costs zero for a cached call but still records it (§14.3)", () => {
    const { meter } = meterFor();
    const uncached = meter.record({
      kind: "llm",
      provider: "google",
      model: "gemini-2.5-flash",
      inputTokens: 1000,
      outputTokens: 200,
      subjectId: "req_1",
    });
    const cached = meter.record({
      kind: "llm",
      provider: "google",
      model: "gemini-2.5-flash",
      inputTokens: 1000,
      outputTokens: 200,
      cached: true,
      subjectId: "req_1",
    });
    expect(cached.costMicroUsd).toBe(0);
    expect(cached.cached).toBe(true);
    expect(meter.totalCostMicroUsd()).toBe(uncached.costMicroUsd);
  });

  it("freezes a price snapshot and flags a missing price row (§14.2)", () => {
    const { meter } = meterFor();
    const event = meter.record({
      kind: "llm",
      provider: "google",
      model: "model-with-no-price-row",
      inputTokens: 10,
      subjectId: "req_1",
    });
    expect(event.unitPriceSnapshot.missing).toBe(true);
    expect(event.costMicroUsd).toBe(0);
    expect(event.meta.priceMissing).toBe(true);
  });

  it("stamps every event with the verified tenant, never a body field", async () => {
    const { world, meter } = meterFor();
    meter.record({
      kind: "queue",
      provider: "cloudflare",
      model: "events",
      units: 1,
      subjectId: "s",
    });
    await meter.flush({ runId: undefined });
    expect(world.published[0]?.tenantId).toBe(TENANT_A);
    expect(
      world.published[0]?.usageEvents.every((e) => e.tenantId === TENANT_A),
    ).toBe(true);
  });

  it("carries guardrail events in the same message (§10.4)", async () => {
    const { world, meter } = meterFor();
    meter.recordGuardrail({
      eventId: "ge_1",
      stage: "retrieval",
      guardId: "retrieval-prompt-injection",
      verdict: "flag",
      reasons: ["pattern_match"],
      at: new Date(world.clock.now).toISOString(),
    });
    await meter.flush();
    expect(world.published[0]?.guardrailEvents).toHaveLength(1);
    expect(world.published[0]?.guardrailEvents[0]?.tenantId).toBe(TENANT_A);
  });

  it("never puts raw content in the message — ids and counters only", async () => {
    const { world, meter } = meterFor();
    meter.record({
      kind: "llm",
      model: "gemini-2.5-flash",
      inputTokens: 1234,
      outputTokens: 56,
      subjectId: "req_1",
      meta: { stage: "answer" },
    });
    await meter.flush();
    const serialized = JSON.stringify(world.published[0]);
    expect(serialized).not.toContain("prompt");
    expect(serialized.length).toBeLessThan(4096);
  });
});
