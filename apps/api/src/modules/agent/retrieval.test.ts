import { describe, expect, it } from "vitest";
import type { StepEstimate } from "@platform/core";
import { createAgentRetrieval } from "./retrieval.js";
import { createTestDeps } from "../../testing/deps.js";
import {
  createWorld,
  FakeEmbeddingProvider,
  FakeLlmProvider,
  FakeReranker,
  scopeFor,
  seedDocument,
  TENANT_A,
} from "../../testing/fakes.js";

const RUN = "33333333-3333-4333-8333-333333333333";
const DOC = "11111111-1111-4111-8111-111111111111";
const VER = "44444444-4444-4444-8444-444444444444";
const CHUNK = "22222222-2222-4222-8222-222222222222";
function harness() {
  const world = createWorld();
  seedDocument(world, {
    tenantId: TENANT_A,
    documentId: DOC,
    versionId: VER,
    title: "Refund",
    chunks: [
      { id: CHUNK, text: "Refunds are allowed for thirty days", pageStart: 1 },
      {
        id: VER,
        text: "Refund requests require original receipts",
        pageStart: 2,
      },
    ],
  });
  const test = createTestDeps({ world });
  const scope = scopeFor();
  const meter = test.deps.createMeter(scope);
  const reservations: StepEstimate[] = [];
  const retrieve = (
    reserve = (estimate: StepEstimate) => {
      reservations.push(estimate);
    },
  ) => {
    const adapter = createAgentRetrieval(test.deps, scope, RUN, meter);
    return {
      adapter,
      result: adapter.retrieve({
        query: "refund policy",
        route: "lookup",
        signal: new AbortController().signal,
        reserve,
      }),
    };
  };
  return { ...test, meter, reservations, retrieve };
}
describe("agent retrieval budgeting and accounting", () => {
  it("reserves and meters embedding exactly once, and hydrates wider than snippets", async () => {
    const h = harness();
    const { result, adapter } = h.retrieve();
    const evidence = await result;
    await adapter.settlePaidCalls();
    expect(evidence.chunks.length).toBeGreaterThan(0);
    expect(evidence.chunks[0]?.text.length).toBeGreaterThan(0);
    expect(evidence.calibratedScore).toBeUndefined();
    expect(h.reservations).toHaveLength(1);
    expect(h.meter.events.filter((e) => e.kind === "embedding")).toHaveLength(
      1,
    );
    expect(h.reservations[0]?.costMicroUsd).toBeGreaterThanOrEqual(
      h.meter.totalCostMicroUsd(),
    );
    await h.meter.flush({ runId: RUN });
    expect(h.world.published).toHaveLength(1);
  });
  it("does not construct graph adapters when application plan policy disables them", async () => {
    const h = harness();
    let constructions = 0;
    const forbidden = () => {
      constructions++;
      throw Error("graph plan bypass");
    };
    h.deps.backend.graph = { forTenant: forbidden };
    h.deps.backend.entities = { forTenant: forbidden };
    const adapter = createAgentRetrieval(h.deps, scopeFor(), RUN, h.meter);
    const result = await adapter.retrieve({
      query: "refund",
      route: "relational",
      allowGraph: false,
      signal: new AbortController().signal,
      reserve: (e) => {
        h.reservations.push(e);
      },
    });
    await adapter.settlePaidCalls();
    expect(constructions).toBe(0);
    expect(result.degraded).toContain("graph");
    expect(result.chunks.length).toBeGreaterThan(0);
  });
  it("does not let search degradation swallow a budget denial", async () => {
    const h = harness();
    await expect(
      h.retrieve(() => {
        throw Error("budget_denied");
      }).result,
    ).rejects.toThrow("budget_denied");
    expect(h.world.calls.embed).toBe(0);
    expect(h.meter.events).toHaveLength(0);
  });
  it("requires known prices before dispatching query embeddings", async () => {
    const h = harness();
    h.deps.embeddings = new FakeEmbeddingProvider(h.world, {
      model: "unpriced",
    });
    await expect(h.retrieve().result).rejects.toThrow(
      "retrieval_price_missing",
    );
    expect(h.world.calls.embed).toBe(0);
  });
  it("records explicitly estimated usage on a timed-out non-cooperative embedding", async () => {
    const h = harness();
    h.deps.policies.retrieval = structuredClone(h.deps.policies.retrieval);
    h.deps.policies.retrieval.timeouts.embedMs = 5;
    h.deps.embeddings = {
      space: h.deps.embeddings.space,
      embed: async () => new Promise(() => {}),
    };
    const { result, adapter } = h.retrieve();
    const evidence = await result;
    await adapter.settlePaidCalls();
    expect(evidence.degraded).toContain("reduced_context");
    expect(h.meter.events.filter((e) => e.kind === "embedding")).toHaveLength(
      1,
    );
    expect(h.meter.events[0]?.meta.usageEstimated).toBe(true);
    expect(h.meter.events[0]?.meta.outcome).toBe("unconfirmed");
  });
  it("budgets Workers-AI reranking and meters it once with the pricing provider key", async () => {
    const h = harness();
    h.deps.reranker = new FakeReranker({
      usage: {
        provider: "workers-ai",
        model: "@cf/baai/bge-reranker-base",
        inputTokens: 10,
      },
    });
    const { result, adapter } = h.retrieve();
    const evidence = await result;
    await adapter.settlePaidCalls();
    expect(h.reservations).toHaveLength(2);
    expect(evidence.calibratedScore).toBeGreaterThan(0);
    const events = h.meter.events.filter((e) => e.kind === "rerank");
    expect(events).toHaveLength(1);
    expect(events[0]?.provider).toBe("cloudflare-workers-ai");
    expect(events[0]?.unitPriceSnapshot.missing).not.toBe(true);
  });
  it("fails closed on missing usage from a paid reranker", async () => {
    const h = harness();
    h.deps.reranker = new FakeReranker();
    await expect(h.retrieve().result).rejects.toThrow(
      "missing_paid_rerank_usage",
    );
    expect(
      h.meter.events.filter((e) => e.kind === "rerank")[0]?.meta.usageEstimated,
    ).toBe(true);
  });
  it("does not confuse listwise ranks with calibrated rerank scores", async () => {
    const h = harness();
    h.deps.env.RERANK_MODEL = "gemini-3.1-flash-lite";
    h.deps.reranker = new FakeReranker({ adapter: "gemini_listwise" });
    const llm = new FakeLlmProvider(h.world, () => "[1,0]");
    h.deps.llm = llm;
    const { result, adapter } = h.retrieve();
    const evidence = await result;
    await adapter.settlePaidCalls();
    expect(evidence.calibratedScore).toBeUndefined();
    expect(h.meter.events.filter((e) => e.kind === "llm")).toHaveLength(1);
    expect(h.meter.events.filter((e) => e.kind === "rerank")).toHaveLength(0);
    expect(llm.requests[0]?.retry).toBe(false);
    expect(h.reservations.some((r) => r.llmCalls === 1)).toBe(true);
  });
  it("cannot start paid work after closing the accounting scope", async () => {
    const h = harness();
    const adapter = createAgentRetrieval(h.deps, scopeFor(), RUN, h.meter);
    await adapter.settlePaidCalls();
    await expect(
      adapter.retrieve({
        query: "refund",
        route: "lookup",
        signal: new AbortController().signal,
        reserve: () => {},
      }),
    ).rejects.toThrow("retrieval_cancelled");
    expect(h.world.calls.embed).toBe(0);
  });
});

describe("speculative query embedding single-flight", () => {
  function setup() {
    const h = harness();
    const adapter = createAgentRetrieval(h.deps, scopeFor(), RUN, h.meter);
    const context = {
      signal: new AbortController().signal,
      reserve: (e: StepEstimate) => {
        h.reservations.push(e);
      },
    };
    return { ...h, adapter, context };
  }
  it("shares simultaneous normalized query preparations with actual search", async () => {
    const h = setup();
    await Promise.all([
      h.adapter.prepareQuery!({ ...h.context, query: " Refund  POLICY " }),
      h.adapter.prepareQuery!({ ...h.context, query: "refund policy" }),
    ]);
    const result = await h.adapter.retrieve({
      ...h.context,
      query: "refund policy",
      route: "lookup",
    });
    await h.adapter.settlePaidCalls();
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(h.world.calls.embed).toBe(1);
    expect(h.reservations).toHaveLength(1);
    expect(h.meter.events.filter((e) => e.kind === "embedding")).toHaveLength(
      1,
    );
  });
  it("does not retry an unconfirmed provider call when search consumes its failed preparation", async () => {
    const h = setup();
    h.deps.embeddings = new FakeEmbeddingProvider(h.world, {
      failWith: new Error("offline"),
    });
    await h.adapter.prepareQuery!({ ...h.context, query: "refund policy" });
    const result = await h.adapter.retrieve({
      ...h.context,
      query: "refund policy",
      route: "lookup",
    });
    await h.adapter.settlePaidCalls();
    expect(result.degraded).toContain("reduced_context");
    expect(h.world.calls.embed).toBe(1);
    expect(h.meter.events.filter((e) => e.kind === "embedding")).toHaveLength(
      1,
    );
    expect(h.meter.events[0]?.meta).toMatchObject({
      usageEstimated: true,
      outcome: "unconfirmed",
    });
  });
  it("never treats missing prices or reservation rejection as a transient dependency failure", async () => {
    const h = setup();
    await expect(
      h.adapter.prepareQuery!({
        ...h.context,
        query: "refund policy",
        reserve: () => {
          throw Error("budget");
        },
      }),
    ).rejects.toThrow("embedding_budget_denied");
    expect(h.world.calls.embed).toBe(0);
    const other = setup();
    other.deps.embeddings = new FakeEmbeddingProvider(other.world, {
      model: "unpriced",
    });
    await expect(
      other.adapter.prepareQuery!({ ...other.context, query: "refund policy" }),
    ).rejects.toThrow("retrieval_price_missing");
    expect(other.world.calls.embed).toBe(0);
  });
  it("meters an unused speculative query and a different follow-up query separately", async () => {
    const h = setup();
    await h.adapter.prepareQuery!({ ...h.context, query: "original query" });
    await h.adapter.retrieve({
      ...h.context,
      query: "refund policy",
      route: "lookup",
    });
    await h.adapter.settlePaidCalls();
    expect(h.world.calls.embed).toBe(2);
    expect(h.reservations).toHaveLength(2);
    expect(h.meter.events.filter((e) => e.kind === "embedding")).toHaveLength(
      2,
    );
  });
  it("does no paid preparation for an aborted or closed run", async () => {
    const h = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      h.adapter.prepareQuery!({
        ...h.context,
        query: "refund",
        signal: controller.signal,
      }),
    ).rejects.toThrow("retrieval_cancelled");
    await h.adapter.settlePaidCalls();
    await expect(
      h.adapter.prepareQuery!({ ...h.context, query: "refund" }),
    ).rejects.toThrow("retrieval_cancelled");
    expect(h.world.calls.embed).toBe(0);
  });
});

describe("speculative embedding invalid usage remains fatal", () => {
  it.each([-1, 1.25, Number.NaN, 10000000])(
    "rejects provider usage %s and never buys a retry",
    async (tokens) => {
      const h = harness();
      const base = h.deps.embeddings;
      h.deps.embeddings = {
        space: base.space,
        embed: async (texts, task) => {
          const result = await base.embed(texts, task);
          return { ...result, usage: { ...result.usage, tokens } };
        },
      };
      const adapter = createAgentRetrieval(h.deps, scopeFor(), RUN, h.meter);
      const context = {
        signal: new AbortController().signal,
        reserve: () => {},
      };
      await expect(
        adapter.prepareQuery!({ ...context, query: "refund policy" }),
      ).rejects.toThrow();
      await expect(
        adapter.retrieve({
          ...context,
          query: "refund policy",
          route: "lookup",
        }),
      ).rejects.toThrow();
      await adapter.settlePaidCalls();
      expect(h.world.calls.embed).toBe(1);
      expect(h.meter.events.filter((e) => e.kind === "embedding")).toHaveLength(
        1,
      );
    },
  );
});
