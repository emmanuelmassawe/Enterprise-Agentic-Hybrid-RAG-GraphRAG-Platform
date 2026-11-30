import { describe, expect, it, vi } from "vitest";
import { createTestDeps } from "../../testing/deps.js";
import {
  createWorld,
  seedDocument,
  scopeFor,
  TENANT_A,
  TENANT_B,
  FakeGraphIndex,
} from "../../testing/fakes.js";
import { createAgentTools, type ToolContext } from "./tools.js";
import { createAgentRetrieval } from "./retrieval.js";
import type { StepEstimate } from "@platform/core";

const RUN = "33333333-3333-4333-8333-333333333333",
  DOC = "11111111-1111-4111-8111-111111111111",
  CHUNK = "22222222-2222-4222-8222-222222222222",
  VER = "44444444-4444-4444-8444-444444444444";
function setup() {
  const world = createWorld();
  seedDocument(world, {
    tenantId: TENANT_A,
    documentId: DOC,
    versionId: VER,
    title: "Refund",
    chunks: [
      { id: CHUNK, text: "Refunds are allowed for thirty days", pageStart: 1 },
    ],
  });
  const { deps } = createTestDeps({ world });
  const scope = { ...scopeFor(), plan: "pro" };
  const meter = deps.createMeter(scope);
  const retrieval = createAgentRetrieval(deps, scope, RUN, meter);
  const tools = createAgentTools(deps, scope, RUN, retrieval);
  const reservations: StepEstimate[] = [];
  const context: ToolContext = {
    signal: new AbortController().signal,
    route: "lookup",
    flagged: false,
    reserve: (e) => {
      reservations.push(e);
    },
    check: async (text) => text,
  };
  return { world, deps, tools, retrieval, context, reservations, scope };
}
const chunks = { name: "get_chunks", arguments: { ids: [CHUNK] } };
describe("closed read-only agent tool boundary", () => {
  it("reserves before I/O and writes metadata-only intent/result audit", async () => {
    const h = setup();
    const result = await h.tools.execute(chunks, h.context);
    expect(result.chunks[0]?.chunkId).toBe(CHUNK);
    expect(h.reservations).toEqual([
      { llmCalls: 0, inputTokens: 0, toolCalls: 1, costMicroUsd: 0 },
    ]);
    expect(h.world.audit.map((a) => a.action)).toEqual([
      "agent.tool.started",
      "agent.tool.succeeded",
    ]);
    expect(h.world.audit[1]).toMatchObject({
      tenantId: TENANT_A,
      actor: h.scope.userId,
      targetId: RUN,
      meta: { tool: "get_chunks", resultCount: 1, tier: "T0" },
    });
    expect(JSON.stringify(h.world.audit)).not.toContain(CHUNK);
    expect(JSON.stringify(h.world.audit)).not.toContain("Refund");
  });
  it.each([
    { name: "send_email", arguments: { to: "private@example.test" } },
    { name: "get_chunks", arguments: { ids: [CHUNK], tenantId: TENANT_B } },
    { ...chunks, tier: "T0" },
    { name: "graph_explore", arguments: { entities: [DOC], hops: 5 } },
    { name: "list_documents", arguments: { limit: 21 } },
  ])(
    "denies unlisted or malformed tool requests before any read %#",
    async (input) => {
      const h = setup();
      const read = vi.spyOn(h.deps.backend.hydrator, "forTenant");
      await expect(h.tools.execute(input, h.context)).rejects.toThrow(
        "tool_invalid_call",
      );
      expect(read).not.toHaveBeenCalled();
      expect(h.reservations).toHaveLength(0);
      expect(h.world.audit[0]?.meta).toMatchObject({
        phase: "denied",
        reason: "invalid_call",
        tool: null,
      });
      expect(JSON.stringify(h.world.audit)).not.toContain("private");
    },
  );
  it("never reads data when permission, configured tier or risk escalation deny execution", async () => {
    for (const mode of [
      "permission",
      "tier",
      "flag",
      "approval",
      "duplicate-tier",
    ] as const) {
      const h = setup();
      h.deps.policies.hitl = structuredClone(h.deps.policies.hitl);
      if (mode === "tier") h.deps.policies.hitl.readOnlyTools.get_chunks = "T2";
      if (mode === "flag") h.context.flagged = true;
      if (mode === "approval")
        h.deps.policies.hitl.tiers[0]!.requiresApproval = true;
      if (mode === "duplicate-tier")
        h.deps.policies.hitl.tiers.push({ ...h.deps.policies.hitl.tiers[0]! });
      const tools = createAgentTools(
        h.deps,
        { ...h.scope, role: mode === "permission" ? "unknown" : "admin" },
        RUN,
        h.retrieval,
      );
      const read = vi.spyOn(h.deps.backend.hydrator, "forTenant");
      await expect(tools.execute(chunks, h.context)).rejects.toThrow(
        "tool_policy_denied",
      );
      expect(read).not.toHaveBeenCalled();
      expect(h.reservations).toHaveLength(0);
    }
  });
  it("does not dispatch after budget denial or cancellation", async () => {
    for (const cancelled of [false, true]) {
      const h = setup();
      const read = vi.spyOn(h.deps.backend.hydrator, "forTenant");
      if (cancelled) h.context.signal = AbortSignal.abort();
      else
        h.context.reserve = () => {
          throw Error("private budget details");
        };
      await expect(h.tools.execute(chunks, h.context)).rejects.toThrow(
        cancelled ? "tool_cancelled" : "tool_budget_denied",
      );
      expect(read).not.toHaveBeenCalled();
    }
  });
  it("fails closed before read if intent audit or guard fails", async () => {
    for (const failAudit of [false, true]) {
      const h = setup();
      const read = vi.spyOn(h.deps.backend.hydrator, "forTenant");
      if (failAudit)
        h.deps.backend.toolAudit.forTenant = () => ({
          record: async () => {
            throw Error("audit unavailable");
          },
        });
      else
        h.context.check = async () => {
          throw Error("guard failure");
        };
      const tools = createAgentTools(h.deps, h.scope, RUN, h.retrieval);
      await expect(tools.execute(chunks, h.context)).rejects.toThrow();
      expect(read).not.toHaveBeenCalled();
    }
  });
  it("does not return data when result audit fails", async () => {
    const h = setup();
    let writes = 0;
    h.deps.backend.toolAudit.forTenant = () => ({
      record: async () => {
        if (++writes > 1) throw Error("audit unavailable");
      },
    });
    const tools = createAgentTools(h.deps, h.scope, RUN, h.retrieval);
    await expect(tools.execute(chunks, h.context)).rejects.toThrow(
      "audit unavailable",
    );
  });
  it("reauthorizes chunk IDs for ACL, tenant, deletion and quarantine", async () => {
    for (const mode of [
      "tenant",
      "acl",
      "deleted",
      "quarantine",
      "inactive",
    ] as const) {
      const h = setup();
      if (mode === "tenant") {
        h.world.documents.get(DOC)!.row.tenantId = TENANT_B;
        h.world.chunks[0]!.tenantId = TENANT_B;
      }
      if (mode === "acl")
        h.world.documents.get(DOC)!.row.visibility = "restricted";
      if (mode === "deleted")
        h.world.documents.get(DOC)!.row.deletedAt = new Date();
      if (mode === "quarantine")
        h.world.chunks[0]!.flags.push("injection_suspected");
      if (mode === "inactive") h.world.chunks[0]!.isActive = false;
      expect((await h.tools.execute(chunks, h.context)).chunks, mode).toEqual(
        [],
      );
    }
  });
  it("search preserves document filters and uses metered paid-call reservations", async () => {
    const h = setup();
    const result = await h.tools.execute(
      {
        name: "search_knowledge",
        arguments: { query: "refund", filters: { documentIds: [VER] } },
      },
      h.context,
    );
    expect(result.chunks).toEqual([]);
    expect(h.world.calls.embed).toBe(1);
    expect(h.reservations.some((r) => r.toolCalls === 1)).toBe(true);
    expect(h.reservations.some((r) => r.inputTokens > 0)).toBe(true);
    await h.retrieval.settlePaidCalls();
  });
  it("lists authorized metadata only, never citation evidence or storage keys", async () => {
    const h = setup();
    const result = await h.tools.execute(
      { name: "list_documents", arguments: { limit: 1 } },
      h.context,
    );
    expect(result.chunks).toEqual([]);
    expect(JSON.parse(result.observations!)).toEqual({
      documents: [{ id: DOC, title: "Refund" }],
    });
    expect(result.observations).not.toContain("r2");
    h.world.documents.get(DOC)!.row.visibility = "restricted";
    const denied = await h.tools.execute(
      { name: "list_documents", arguments: {} },
      h.context,
    );
    expect(JSON.parse(denied.observations!)).toEqual({ documents: [] });
  });
  it("graph uses bounded templates/hops and hydrates every graph hit through Neon", async () => {
    const h = setup();
    const graph = new FakeGraphIndex(h.scope, {
      hits: [{ id: CHUNK, score: 1 }],
    });
    h.deps.backend.graph = { forTenant: () => graph };
    const result = await h.tools.execute(
      { name: "graph_explore", arguments: { entities: [DOC], hops: 4 } },
      h.context,
    );
    expect(result.chunks[0]?.chunkId).toBe(CHUNK);
    expect(graph.calls[0]).toMatchObject({
      template: "paths",
      hops: Math.min(4, h.deps.policies.retrieval.graphHops),
      entityIds: [DOC],
    });
    h.world.documents.get(DOC)!.row.visibility = "restricted";
    expect(
      (
        await h.tools.execute(
          { name: "graph_explore", arguments: { entities: [DOC], hops: 1 } },
          h.context,
        )
      ).chunks,
    ).toEqual([]);
  });
  it("records graph degradation for missing backend and denies graph-disabled plans", async () => {
    const h = setup();
    const call = {
      name: "graph_explore",
      arguments: { entities: [DOC], hops: 1 },
    };
    expect((await h.tools.execute(call, h.context)).degraded).toEqual([
      "graph",
    ]);
    const tools = createAgentTools(
      h.deps,
      { ...h.scope, plan: "free" },
      RUN,
      h.retrieval,
    );
    await expect(tools.execute(call, h.context)).rejects.toThrow(
      "tool_policy_denied",
    );
  });
  it("rechecks risk raised by argument guards before any backend read", async () => {
    const h = setup();
    let risk = false;
    h.context.hasRisk = () => risk;
    h.context.check = async (text) => {
      risk = true;
      return text;
    };
    const read = vi.spyOn(h.deps.backend.hydrator, "forTenant");
    await expect(h.tools.execute(chunks, h.context)).rejects.toThrow(
      "tool_policy_denied",
    );
    expect(read).not.toHaveBeenCalled();
    expect(h.world.audit.at(-1)?.meta).toMatchObject({
      phase: "denied",
      tier: "T1",
    });
  });
  it("bounds a non-cooperative graph and records degradation without raw errors", async () => {
    vi.useFakeTimers();
    try {
      const h = setup();
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      h.deps.backend.graph = {
        forTenant: () => ({
          retrieve: () => {
            started();
            return new Promise(() => {});
          },
        }),
      };
      const pending = h.tools.execute(
        { name: "graph_explore", arguments: { entities: [DOC], hops: 1 } },
        h.context,
      );
      await ready;
      await vi.advanceTimersByTimeAsync(
        h.deps.policies.retrieval.timeouts.graphMs,
      );
      expect((await pending).degraded).toEqual(["graph"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("withholds a late hydration result after request cancellation", async () => {
    const h = setup();
    const controller = new AbortController();
    h.context.signal = controller.signal;
    let started!: () => void, finish!: (value: []) => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    h.deps.backend.hydrator.forTenant = () => ({
      hydrate: () => {
        started();
        return new Promise<[]>((resolve) => {
          finish = resolve;
        });
      },
    });
    const pending = expect(h.tools.execute(chunks, h.context)).rejects.toThrow(
      "tool_execution_failed",
    );
    await ready;
    controller.abort();
    await pending;
    finish([]);
    expect(h.world.audit.at(-1)?.meta).toMatchObject({
      phase: "failed",
      reason: "cancelled",
    });
    expect(h.world.audit.some((a) => a.action === "agent.tool.succeeded")).toBe(
      false,
    );
  });
  it("cannot bypass the graph plan gate through search_knowledge", async () => {
    const h = setup();
    const scope = { ...h.scope, plan: "free" };
    const retrieve = vi.fn(async () => ({ chunks: [], degraded: [] }));
    const tools = createAgentTools(h.deps, scope, RUN, {
      ...h.retrieval,
      retrieve,
    });
    await tools.execute(
      { name: "search_knowledge", arguments: { query: "refund" } },
      { ...h.context, route: "relational" },
    );
    expect(retrieve).toHaveBeenCalledWith(
      expect.objectContaining({ allowGraph: false }),
    );
  });
});
