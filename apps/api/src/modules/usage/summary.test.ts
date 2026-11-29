import { describe, expect, it } from "vitest";
import { UsageSummaryResponseSchema, usageEventId } from "@platform/contracts";
import type { UsageEvent } from "@platform/contracts";
import { usageSummary } from "./summary.js";
import {
  FakeBackend,
  TENANT_A,
  TENANT_B,
  createWorld,
  scopeFor,
  seedDocument,
  type FakeWorld,
} from "../../testing/fakes.js";

/**
 * Usage summary (agent.md §11 `GET /v1/usage`, §14.6 dashboard, §14.7 storage).
 *
 * The module is a thin use case over the `UsageStore` port, so the tests pin
 * the things that are easy to get wrong silently: the default window, which
 * events fall inside it, and the fact that another tenant's spend can never
 * appear in the totals (§12.3).
 */

const DAY = 86_400_000;
const NOW = 1_700_000_000_000; // world clock default

function eventFor(params: {
  tenantId?: string;
  kind?: UsageEvent["kind"];
  model?: string;
  costMicroUsd: number;
  ts: string;
  inputTokens?: number;
  subject: string;
  callIndex?: number;
}): UsageEvent {
  const tenantId = params.tenantId ?? TENANT_A;
  return {
    eventId: usageEventId({
      tenantId,
      kind: params.kind ?? "embedding",
      subjectId: params.subject,
      callIndex: params.callIndex ?? 0,
    }),
    tenantId,
    ts: params.ts,
    kind: params.kind ?? "embedding",
    provider: "google",
    model: params.model ?? "gemini-embedding-001",
    inputTokens: params.inputTokens ?? 0,
    outputTokens: 0,
    units: 0,
    unitPriceSnapshot: { reviewedAt: "2026-11-29", currency: "USD" },
    costMicroUsd: params.costMicroUsd,
    cached: false,
    meta: {},
  };
}

function setup(events: readonly UsageEvent[] = []) {
  const world: FakeWorld = createWorld();
  world.clock.now = NOW;
  const backend = new FakeBackend(world);
  const scope = scopeFor();
  const usage = backend.usage.forTenant(scope);
  return { world, backend, scope, usage, seed: async () => usage.insertUsage(events) };
}

const iso = (ms: number) => new Date(ms).toISOString();

describe("usageSummary", () => {
  it("defaults to the 30 days ending at the injected clock", async () => {
    const ctx = setup();
    const result = await usageSummary({ usage: ctx.usage }, ctx.scope, { groupBy: "day" }, () => new Date(NOW));

    expect(result.to).toBe(iso(NOW));
    expect(result.from).toBe(iso(NOW - 30 * DAY));
    expect(result.tenantId).toBe(TENANT_A);
    expect(result.totalEvents).toBe(0);
    expect(result.totalCostMicroUsd).toBe(0);
    expect(result.buckets).toEqual([]);
  });

  it("honours an explicit window and passes it to the store", async () => {
    const from = iso(NOW - 3 * DAY);
    const to = iso(NOW - DAY);
    const ctx = setup([
      eventFor({ costMicroUsd: 100, ts: iso(NOW - 2 * DAY), subject: "in_window" }),
      eventFor({ costMicroUsd: 900, ts: iso(NOW - 10 * DAY), subject: "before_window" }),
      eventFor({ costMicroUsd: 700, ts: iso(NOW), subject: "after_window" }),
    ]);
    await ctx.seed();

    const result = await usageSummary(
      { usage: ctx.usage },
      ctx.scope,
      { from, to, groupBy: "day" },
      () => new Date(NOW),
    );

    expect(result.from).toBe(from);
    expect(result.to).toBe(to);
    expect(result.totalEvents).toBe(1);
    expect(result.totalCostMicroUsd).toBe(100);
  });

  it("defaults `from` relative to an explicit `to`", async () => {
    const ctx = setup();
    const to = iso(NOW - 5 * DAY);
    const result = await usageSummary({ usage: ctx.usage }, ctx.scope, { to, groupBy: "kind" }, () => new Date(NOW));
    expect(result.to).toBe(to);
    expect(result.from).toBe(iso(NOW - 35 * DAY));
  });

  it("groups by kind and by model", async () => {
    const ctx = setup([
      eventFor({ kind: "embedding", costMicroUsd: 150, ts: iso(NOW - DAY), subject: "req_1" }),
      eventFor({ kind: "llm", model: "gemini-3.5-flash-lite", costMicroUsd: 400, ts: iso(NOW - DAY), subject: "req_1", callIndex: 1 }),
      eventFor({ kind: "llm", model: "gemini-3.5-flash-lite", costMicroUsd: 250, ts: iso(NOW - DAY), subject: "req_2" }),
    ]);
    await ctx.seed();

    const byKind = await usageSummary({ usage: ctx.usage }, ctx.scope, { groupBy: "kind" }, () => new Date(NOW));
    expect(byKind.buckets.map((b) => [b.key, b.costMicroUsd, b.events]).sort()).toEqual([
      ["embedding", 150, 1],
      ["llm", 650, 2],
    ]);
    expect(byKind.totalCostMicroUsd).toBe(800);
    expect(byKind.totalEvents).toBe(3);

    const byModel = await usageSummary({ usage: ctx.usage }, ctx.scope, { groupBy: "model" }, () => new Date(NOW));
    expect(byModel.buckets.map((b) => b.key).sort()).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-embedding-001",
    ]);
  });

  it("never includes another tenant's spend (§12.3)", async () => {
    const ctx = setup();
    // Insert through each tenant's own scoped store, as the queue consumer does.
    await ctx.usage.insertUsage([
      eventFor({ costMicroUsd: 120, ts: iso(NOW - DAY), subject: "mine" }),
    ]);
    await ctx.backend.usage
      .forTenant(scopeFor({ tenantId: TENANT_B }))
      .insertUsage([eventFor({ tenantId: TENANT_B, costMicroUsd: 9_999, ts: iso(NOW - DAY), subject: "theirs" })]);

    const result = await usageSummary({ usage: ctx.usage }, ctx.scope, { groupBy: "day" }, () => new Date(NOW));
    expect(result.totalCostMicroUsd).toBe(120);
    expect(result.totalEvents).toBe(1);
    expect(ctx.world.usageEvents).toHaveLength(2); // both rows exist; only one is visible
  });

  it("reports storage metrics for free-tier headroom (§14.7)", async () => {
    const ctx = setup();
    seedDocument(ctx.world, {
      tenantId: TENANT_A,
      documentId: "doc-1",
      versionId: "ver-1",
      title: "Report",
      chunks: [
        { id: "c1", text: "kept chunk" },
        { id: "c2", text: "stale chunk", isActive: false },
        { id: "c3", text: "quarantined chunk", flags: ["injection_suspected"] },
      ],
    });
    seedDocument(ctx.world, {
      tenantId: TENANT_A,
      documentId: "doc-2",
      versionId: "ver-2",
      title: "Deleted",
      status: "deleted",
    });
    seedDocument(ctx.world, {
      tenantId: TENANT_B,
      documentId: "doc-b",
      versionId: "ver-b",
      title: "Other tenant",
      chunks: [{ id: "cb1", text: "not mine" }],
    });

    const result = await usageSummary({ usage: ctx.usage }, ctx.scope, { groupBy: "day" }, () => new Date(NOW));
    expect(result.storage.documents).toBe(2); // tenant A only
    expect(result.storage.activeDocuments).toBe(1);
    expect(result.storage.chunks).toBe(3);
    expect(result.storage.activeChunks).toBe(2);
    expect(result.storage.quarantinedChunks).toBe(1);
    expect(result.storage.bytesUsed).toBe("kept chunk".length + "stale chunk".length + "quarantined chunk".length);
  });

  it("returns a payload that satisfies the wire contract", async () => {
    const ctx = setup([eventFor({ costMicroUsd: 42, ts: iso(NOW - DAY), subject: "req_ok" })]);
    await ctx.seed();
    const result = await usageSummary({ usage: ctx.usage }, ctx.scope, { groupBy: "day" }, () => new Date(NOW));
    expect(() => UsageSummaryResponseSchema.parse(result)).not.toThrow();
  });
});
