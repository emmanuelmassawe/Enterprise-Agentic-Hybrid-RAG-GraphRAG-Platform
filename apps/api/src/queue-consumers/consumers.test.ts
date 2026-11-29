import { describe, expect, it } from "vitest";
import { createLogger } from "@platform/observability";
import { consumeEvents, type QueueMessageLike } from "./events.consumer.js";
import { consumeWebhooks, eventTypeOf } from "./webhooks.consumer.js";
import { FakeBackend, TENANT_A, USER_A, createWorld, scopeFor } from "../testing/fakes.js";

/**
 * Queue consumers (agent.md §4.6): batched, idempotent, and never leaking
 * document text. A poison message is acked (retrying it cannot succeed); a
 * transient failure is retried.
 */

function message(body: unknown, state: { acked: number; retried: number }): QueueMessageLike {
  return {
    body,
    ack: async () => {
      state.acked += 1;
    },
    retry: async () => {
      state.retried += 1;
    },
  };
}

function eventsBody(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    tenantId: TENANT_A,
    usageEvents: [
      {
        eventId: "ue_tenant_a_embedding_req_1_0",
        tenantId: TENANT_A,
        userId: USER_A,
        ts: new Date(1_700_000_000_000).toISOString(),
        kind: "embedding",
        provider: "google",
        model: "gemini-embedding-001",
        inputTokens: 100,
        outputTokens: 0,
        units: 1,
        unitPriceSnapshot: {},
        costMicroUsd: 5,
        cached: false,
        meta: {},
      },
    ],
    guardrailEvents: [],
    producedAt: new Date(1_700_000_000_000).toISOString(),
    ...overrides,
  };
}

describe("events consumer", () => {
  it("inserts usage events and acks", async () => {
    const world = createWorld();
    const backend = new FakeBackend(world);
    const state = { acked: 0, retried: 0 };
    const result = await consumeEvents(
      { backend, logger: createLogger({}, () => {}) },
      [message(eventsBody(), state)],
    );
    expect(result.inserted).toBe(1);
    expect(state.acked).toBe(1);
    expect(state.retried).toBe(0);
    expect(world.usageEvents).toHaveLength(1);
    expect(world.usageEvents[0]?.eventId).toBe("ue_tenant_a_embedding_req_1_0");
  });

  it("is idempotent: a redelivered message inserts nothing new (§4.6)", async () => {
    const world = createWorld();
    const backend = new FakeBackend(world);
    const state = { acked: 0, retried: 0 };
    const deps = { backend, logger: createLogger({}, () => {}) };
    await consumeEvents(deps, [message(eventsBody(), state)]);
    const second = await consumeEvents(deps, [message(eventsBody(), state)]);
    expect(second.inserted).toBe(0);
    expect(world.usageEvents).toHaveLength(1);
    expect(state.acked).toBe(2); // both deliveries acked, only one counted
  });

  it("acks a malformed message instead of retrying forever", async () => {
    const world = createWorld();
    const backend = new FakeBackend(world);
    const state = { acked: 0, retried: 0 };
    const result = await consumeEvents(
      { backend, logger: createLogger({}, () => {}) },
      [message({ nope: true }, state)],
    );
    expect(result.poison).toBe(1);
    expect(state.acked).toBe(1);
    expect(state.retried).toBe(0);
    expect(world.usageEvents).toHaveLength(0);
  });

  it("never logs message content — codes and counts only (§12.4)", async () => {
    const world = createWorld();
    const backend = new FakeBackend(world);
    const lines: string[] = [];
    const state = { acked: 0, retried: 0 };
    await consumeEvents(
      { backend, logger: createLogger({}, (l) => lines.push(l)) },
      [message({ secretPayload: "SSN 123-45-6789" }, state)],
    );
    expect(lines.join("\n")).not.toContain("123-45-6789");
    expect(lines.join("\n")).toContain("dropping malformed events message");
  });

  it("processes a whole batch, acking each message individually", async () => {
    const world = createWorld();
    const backend = new FakeBackend(world);
    const state = { acked: 0, retried: 0 };
    const bodies = [eventsBody(), { broken: true }, eventsBody({ usageEvents: [] })];
    const result = await consumeEvents(
      { backend, logger: createLogger({}, () => {}) },
      bodies.map((b) => message(b, state)),
    );
    expect(state.acked).toBe(3);
    expect(result.poison).toBe(1);
    expect(result.inserted).toBe(1);
  });

  it("ignores events belonging to another tenant (§12.3)", async () => {
    const world = createWorld();
    const backend = new FakeBackend(world);
    const state = { acked: 0, retried: 0 };
    // The message claims TENANT_A but is consumed with a TENANT_B-scoped store.
    const other = backend.usage.forTenant(scopeFor({ tenantId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }));
    const inserted = await other.insertUsage(eventsBody().usageEvents as never);
    expect(inserted).toBe(0);
    expect(world.usageEvents).toHaveLength(0);
    void state;
  });
});

describe("webhooks consumer", () => {
  it("dispatches to a registered handler and acks", async () => {
    const seen: string[] = [];
    const state = { acked: 0, retried: 0 };
    const handlers = new Map([
      [
        "resend:email.delivered",
        async (ctx: { providerEventId: string }) => {
          seen.push(ctx.providerEventId);
        },
      ],
    ]);
    const result = await consumeWebhooks(
      { logger: createLogger({}, () => {}), handlers },
      [
        message(
          {
            version: 1,
            provider: "resend",
            providerEventId: "evt_1",
            receivedAt: new Date(1_700_000_000_000).toISOString(),
            payload: { type: "email.delivered", id: "evt_1" },
          },
          state,
        ),
      ],
    );
    expect(result.processed).toBe(1);
    expect(seen).toEqual(["evt_1"]);
    expect(state.acked).toBe(1);
  });

  it("acks an unhandled event type without a handler (Phase 1 has none)", async () => {
    const state = { acked: 0, retried: 0 };
    const result = await consumeWebhooks(
      { logger: createLogger({}, () => {}) },
      [
        message(
          {
            version: 1,
            provider: "clerk",
            providerEventId: "evt_2",
            receivedAt: new Date(1_700_000_000_000).toISOString(),
            payload: { type: "user.created" },
          },
          state,
        ),
      ],
    );
    expect(result.unhandled).toBe(1);
    expect(state.acked).toBe(1);
    expect(state.retried).toBe(0);
  });

  it("retries when a handler throws", async () => {
    const state = { acked: 0, retried: 0 };
    const handlers = new Map([
      [
        "resend:*",
        async () => {
          throw new Error("neon unavailable");
        },
      ],
    ]);
    const result = await consumeWebhooks(
      { logger: createLogger({}, () => {}), handlers },
      [
        message(
          {
            version: 1,
            provider: "resend",
            providerEventId: "evt_3",
            receivedAt: new Date(1_700_000_000_000).toISOString(),
            payload: { type: "email.bounced" },
          },
          state,
        ),
      ],
    );
    expect(result.retried).toBe(1);
    expect(state.retried).toBe(1);
    expect(state.acked).toBe(0);
  });

  it("acks a malformed webhook message", async () => {
    const state = { acked: 0, retried: 0 };
    const result = await consumeWebhooks(
      { logger: createLogger({}, () => {}) },
      [message({ provider: "unknown" }, state)],
    );
    expect(result.poison).toBe(1);
    expect(state.acked).toBe(1);
  });

  it("reads the event type from the provider's own field names", () => {
    expect(eventTypeOf("resend", { type: "email.sent" })).toBe("email.sent");
    expect(eventTypeOf("clerk", { event: "user.created" })).toBe("user.created");
    expect(eventTypeOf("clerk", { event_type: "session.ended" })).toBe("session.ended");
    expect(eventTypeOf("clerk", {})).toBe("unknown");
  });
});
