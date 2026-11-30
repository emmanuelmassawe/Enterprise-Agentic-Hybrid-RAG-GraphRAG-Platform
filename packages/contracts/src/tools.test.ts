import { describe, expect, it } from "vitest";
import { AgentToolEventSchema, ReadOnlyToolCallSchema } from "./tools.js";
import { AgentStreamEventSchema } from "./agent.js";
const ID = "22222222-2222-4222-8222-222222222222";
describe("read-only tool contracts", () => {
  it("supports exactly four read-only names with strict argument schemas", () => {
    for (const call of [
      {
        name: "search_knowledge",
        arguments: { query: "refund", filters: { documentIds: [ID] } },
      },
      { name: "graph_explore", arguments: { entities: [ID], hops: 2 } },
      { name: "get_chunks", arguments: { ids: [ID] } },
      { name: "list_documents", arguments: {} },
    ])
      expect(ReadOnlyToolCallSchema.safeParse(call).success).toBe(true);
    expect(
      ReadOnlyToolCallSchema.safeParse({ name: "send_email", arguments: {} })
        .success,
    ).toBe(false);
    expect(
      ReadOnlyToolCallSchema.safeParse({
        name: "get_chunks",
        arguments: { ids: [ID], includeQuarantined: true },
      }).success,
    ).toBe(false);
  });
  it("rejects forged identity/tier, raw Cypher and arbitrary identifier strings", () => {
    for (const call of [
      {
        name: "graph_explore",
        arguments: { entities: [ID], hops: 2, cypher: "MATCH (n) RETURN n" },
      },
      { name: "get_chunks", arguments: { ids: ["http://external.invalid"] } },
      { name: "list_documents", arguments: { tenantId: ID } },
      { name: "get_chunks", arguments: { ids: [ID] }, tier: "T0" },
    ])
      expect(ReadOnlyToolCallSchema.safeParse(call).success).toBe(false);
  });
  it("bounds query length, id batches, hops and list limits", () => {
    for (const call of [
      { name: "search_knowledge", arguments: { query: "x".repeat(1001) } },
      {
        name: "get_chunks",
        arguments: { ids: Array.from({ length: 21 }, () => ID) },
      },
      { name: "graph_explore", arguments: { entities: [], hops: 1 } },
      { name: "graph_explore", arguments: { entities: [ID], hops: 5 } },
      { name: "list_documents", arguments: { limit: 0 } },
    ])
      expect(ReadOnlyToolCallSchema.safeParse(call).success).toBe(false);
  });
  it("exposes only summary fields on SSE/audit events", () => {
    const data = {
      tool: "get_chunks",
      callIndex: 0,
      phase: "succeeded",
      tier: "T0",
      reason: "ok",
      resultCount: 1,
    };
    expect(
      AgentStreamEventSchema.safeParse({ event: "tool_result", data }).success,
    ).toBe(true);
    expect(
      AgentToolEventSchema.safeParse({ ...data, arguments: "private" }).success,
    ).toBe(false);
    expect(
      AgentToolEventSchema.safeParse({ ...data, result: "private" }).success,
    ).toBe(false);
    expect(
      AgentToolEventSchema.safeParse({ ...data, reason: "SQL exception" })
        .success,
    ).toBe(false);
  });
});
