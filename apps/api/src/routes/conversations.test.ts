import { describe, expect, it } from "vitest";
import { signGatewayMarker } from "@platform/auth";
import {
  AgentRunSchema,
  AgentStreamEventSchema,
  type AgentStreamEvent,
} from "@platform/contracts";
import { createApiApp } from "../app.js";
import { createTestDeps, TEST_GATEWAY_SECRET } from "../testing/deps.js";
import {
  createWorld,
  FakeLlmProvider,
  seedDocument,
  TENANT_A,
  TENANT_B,
  USER_A,
} from "../testing/fakes.js";
import type { LlmRequest } from "../ports/index.js";
const OTHER = "99999999-9999-4999-8999-999999999999";
const DOC = "11111111-1111-4111-8111-111111111111",
  VER = "44444444-4444-4444-8444-444444444444",
  CHUNK = "22222222-2222-4222-8222-222222222222";
const answer = {
  answer: `Refunds are allowed for thirty days [${DOC}:1]`,
  citations: [{ chunkId: CHUNK, documentId: DOC, page: 1 }],
  confidence: 0.9,
};
function reply(req: LlmRequest): string {
  if (req.prompt.includes("Task: Safety check")) return '{"safe":true}';
  if (req.prompt.includes("Task: Classify"))
    return '{"route":"lookup","confidence":0.9}';
  if (req.prompt.includes("Task: Decide")) return '{"sufficient":true}';
  if (req.prompt.includes("Task: Check EVERY"))
    return '{"fullyCovered":true,"claims":[{"supported":true}]}';
  return JSON.stringify(answer);
}
interface Identity {
  tenantId?: string;
  userId?: string;
  role?: string;
}
async function headers(identity: Identity = {}, key?: string) {
  const tenantId = identity.tenantId ?? TENANT_A;
  return {
    "content-type": "application/json",
    "x-request-id": "conversation-test",
    "x-tenant-id": tenantId,
    "x-user-id": identity.userId ?? USER_A,
    "x-role": identity.role ?? "member",
    "x-plan": "free",
    "x-gateway-marker": await signGatewayMarker(TEST_GATEWAY_SECRET, {
      tenantId,
      requestId: "conversation-test",
      timestamp: Date.now(),
    }),
    ...(key ? { "idempotency-key": key } : {}),
  };
}
function events(text: string): AgentStreamEvent[] {
  return text
    .trim()
    .split(/\n\n/)
    .filter(Boolean)
    .map((block) => {
      const event = block
        .split("\n")
        .find((line) => line.startsWith("event:"))
        ?.slice(6)
        .trim();
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      return AgentStreamEventSchema.parse({ event, data: JSON.parse(data) });
    });
}
function setup(respond: (request: LlmRequest) => string = reply) {
  const world = createWorld();
  seedDocument(world, {
    tenantId: TENANT_A,
    documentId: DOC,
    versionId: VER,
    title: "Refund policy",
    chunks: [
      { id: CHUNK, text: "Refunds are allowed for thirty days.", pageStart: 1 },
    ],
  });
  const test = createTestDeps({
    world,
    llm: new FakeLlmProvider(world, respond),
  });
  const app = createApiApp(test.deps);
  const create = async (
    key = "conversation-1",
    identity: Identity = {},
    body: unknown = { title: "Private discussion" },
  ) =>
    app.request("http://api/v1/conversations", {
      method: "POST",
      headers: await headers(identity, key),
      body: JSON.stringify(body),
    });
  const conversation = async (
    key = "conversation-1",
    identity: Identity = {},
  ) => {
    const res = await create(key, identity);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const message = async (
    id: string,
    key = "message-key-1",
    identity: Identity = {},
    body: unknown = { content: "What is the refund policy?" },
    signal?: AbortSignal,
  ) =>
    app.request(`http://api/v1/conversations/${id}/messages`, {
      method: "POST",
      headers: await headers(identity, key),
      body: JSON.stringify(body),
      signal,
    });
  const get = async (run: string, identity: Identity = {}) =>
    app.request(`http://api/v1/runs/${run}`, {
      headers: await headers(identity),
    });
  return { ...test, app, world, create, conversation, message, get };
}

describe("conversation and run routes", () => {
  it("supports explicitly negotiated JSON with the same verified persistence and replay gates", async () => {
    const h = setup();
    const id = await h.conversation();
    const send = async () =>
      h.app.request(`http://api/v1/conversations/${id}/messages`, {
        method: "POST",
        headers: {
          ...(await headers({}, "json-message")),
          accept: "application/json",
        },
        body: JSON.stringify({ content: "What is the refund policy?" }),
      });
    const first = await send();
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("application/json");
    expect(await first.json()).toMatchObject({ ...answer, abstained: false });
    const calls = h.world.calls.llm;
    expect((await send()).status).toBe(200);
    expect(h.world.calls.llm).toBe(calls);
    expect(h.world.messages).toHaveLength(2);
  });
  it.each(["json", "sse"])(
    "signals exhausted retrieval dependencies in %s without releasing an answer",
    async (format) => {
      const h = setup();
      const id = await h.conversation();
      h.deps.backend.vector.forTenant = () => ({
        search: async () => {
          throw Error("private vector failure");
        },
      });
      h.deps.backend.lexical.forTenant = () => ({
        adapter: "tsvector",
        search: async () => {
          throw Error("private lexical failure");
        },
      });
      const response = await h.app.request(
        `http://api/v1/conversations/${id}/messages`,
        {
          method: "POST",
          headers: {
            ...(await headers({}, "outage-message")),
            accept:
              format === "json" ? "application/json" : "text/event-stream",
          },
          body: JSON.stringify({ content: "What is the refund policy?" }),
        },
      );
      const wire = await response.text();
      expect(wire).not.toContain("private");
      if (format === "json") {
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe(
          String(h.deps.policies.agent.fallback.retryAfterSeconds),
        );
        expect(JSON.parse(wire)).toMatchObject({
          code: "service_unavailable",
          retry_after_s: h.deps.policies.agent.fallback.retryAfterSeconds,
        });
      } else {
        expect(response.status).toBe(200); // already-open stream cannot change HTTP status
        const parsed = events(wire);
        expect(
          parsed.some((e) => e.event === "token" || e.event === "done"),
        ).toBe(false);
        expect(parsed.at(-1)).toMatchObject({
          event: "error",
          data: {
            code: "service_unavailable",
            retryAfterSeconds: h.deps.policies.agent.fallback.retryAfterSeconds,
          },
        });
      }
      expect(
        h.world.messages.filter((m) => m.role === "assistant"),
      ).toHaveLength(0);
      expect([...h.world.runs.values()][0]?.row.status).toBe("failed");
      const run = [...h.world.runs.values()][0]!.row;
      const metadata = await h.get(run.id);
      expect(await metadata.json()).toMatchObject({
        status: "failed",
        degraded: ["retrieval_only"],
      });
      expect(h.world.published).toHaveLength(1); // paid accounting survives the failure
    },
  );
  it("returns HTTP 503 with retry advice before streaming if admission/storage is unavailable", async () => {
    const h = setup();
    const id = await h.conversation();
    h.deps.backend.conversations.forTenant = () => {
      throw Error("private unavailable store");
    };
    const response = await h.message(id);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe(
      String(h.deps.policies.agent.fallback.retryAfterSeconds),
    );
    expect(await response.text()).not.toContain("private unavailable");
  });
  it("requires the gateway marker", async () => {
    const h = setup();
    expect(
      (
        await h.app.request("http://api/v1/conversations", {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(403);
  });
  it("creates privately and durably deduplicates keys with payload matching", async () => {
    const h = setup();
    const a = await h.create(),
      b = await h.create();
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(await a.json()).toEqual(await b.json());
    expect(h.world.conversations.size).toBe(1);
    expect(
      (await h.create("conversation-1", {}, { title: "Changed" })).status,
    ).toBe(409);
    const other = await h.conversation("conversation-1", { userId: OTHER });
    expect(h.world.conversations.size).toBe(2);
    expect(other).toBeDefined();
    expect(h.world.calls.llm).toBe(0);
  });
  it("rejects body identity/role injection, unsafe keys, malformed paths and oversized input", async () => {
    const h = setup();
    expect((await h.create("bad key")).status).toBe(400);
    expect(
      (await h.create("valid-key", {}, { tenantId: TENANT_B })).status,
    ).toBe(400);
    const id = await h.conversation();
    expect(
      (
        await h.message(
          id,
          "valid-key",
          {},
          { content: "hello", role: "system" },
        )
      ).status,
    ).toBe(400);
    expect(
      (await h.message(id, "valid-key", {}, { content: "x".repeat(1001) }))
        .status,
    ).toBe(400);
    expect((await h.message("not-a-uuid")).status).toBe(400);
    expect((await h.get("not-a-uuid")).status).toBe(400);
    expect(h.world.runs.size).toBe(0);
    expect(h.world.calls.llm).toBe(0);
  });
  it("streams only verified content after persisting messages, traces and final status", async () => {
    const h = setup();
    const id = await h.conversation();
    const response = await h.message(id);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const runId = response.headers.get("x-run-id")!;
    const wire = events(await response.text());
    expect(wire.at(-1)).toMatchObject({
      event: "done",
      data: { ...answer, abstained: false },
    });
    expect(
      wire
        .filter((e) => e.event === "token")
        .map((e) => (e.event === "token" ? e.data.text : ""))
        .join(""),
    ).toBe(answer.answer);
    expect(wire.findIndex((e) => e.event === "token")).toBeGreaterThan(
      wire.findIndex((e) => e.event === "citations"),
    );
    expect(wire.some((e) => e.event === "error")).toBe(false);
    const toolEvents = wire.filter(
      (e) => e.event === "tool_call" || e.event === "tool_result",
    );
    expect(toolEvents.map((e) => e.event)).toEqual([
      "tool_call",
      "tool_result",
    ]);
    expect(toolEvents[0]?.data).toMatchObject({
      tool: "search_knowledge",
      phase: "started",
      tier: "T0",
    });
    expect(JSON.stringify(toolEvents)).not.toContain("refund policy");
    expect(JSON.stringify(toolEvents)).not.toContain("Refunds are allowed");
    const row = h.world.runs.get(runId)!.row;
    expect(row.status).toBe("done");
    expect(row.traces.length).toBeGreaterThan(0);
    expect(
      h.world.messages.filter((m) => m.runId === runId).map((m) => m.role),
    ).toEqual(["user", "assistant"]);
    expect(row.usage.costMicroUsd).toBe(
      h.world.published[0]?.usageEvents.reduce(
        (sum, e) => sum + e.costMicroUsd,
        0,
      ),
    );
    expect(row.reservedUsage!.costMicroUsd).toBeGreaterThanOrEqual(
      row.usage.costMicroUsd,
    );
    const get = await h.get(runId);
    expect(get.status).toBe(200);
    expect(get.headers.get("cache-control")).toBe("no-store");
    const metadata: unknown = await get.json();
    expect(AgentRunSchema.parse(metadata)).toMatchObject({
      id: runId,
      status: "done",
    });
    expect(metadata).not.toHaveProperty("answer");
    expect(JSON.stringify(metadata)).not.toContain("Refunds are allowed");
  });
  it("replays a committed answer without a second model call or assistant message", async () => {
    const h = setup();
    const id = await h.conversation();
    const first = await h.message(id);
    const initial = events(await first.text()).at(-1);
    const calls = h.world.calls.llm,
      embeddingCalls = h.world.calls.embed;
    const second = await h.message(id);
    expect(second.headers.get("x-run-id")).toBe(first.headers.get("x-run-id"));
    expect(second.headers.get("idempotency-replayed")).toBe("true");
    expect(events(await second.text()).at(-1)).toEqual(initial);
    expect(h.world.calls.llm).toBe(calls);
    expect(h.world.calls.embed).toBe(embeddingCalls);
    expect(
      h.world.audit.filter((a) => a.action.startsWith("agent.tool.")),
    ).toHaveLength(2);
    expect(h.world.messages).toHaveLength(2);
    expect(
      (
        await h.message(
          id,
          "message-key-1",
          {},
          { content: "A changed question" },
        )
      ).status,
    ).toBe(409);
  });
  it("does not let tenant peers, admins or another tenant read/append someone else's conversation", async () => {
    const h = setup();
    const id = await h.conversation();
    const first = await h.message(id);
    await first.text();
    const runId = first.headers.get("x-run-id")!;
    for (const identity of [
      { userId: OTHER, role: "admin" },
      { tenantId: TENANT_B, role: "owner" },
    ]) {
      expect((await h.message(id, "another-key", identity)).status).toBe(404);
      expect((await h.get(runId, identity)).status).toBe(404);
    }
    expect(h.world.messages).toHaveLength(2);
  });
  it("does not re-execute an in-flight key, even for concurrent HTTP retries", async () => {
    const h = setup();
    const id = await h.conversation();
    const first = await h.message(id);
    const second = await h.message(id);
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      run_id: first.headers.get("x-run-id"),
    });
    expect(h.world.runs.size).toBe(1);
    await first.text();
    expect(h.world.messages).toHaveLength(2);
  });
  it("enforces per-user concurrency across conversations and bounds conversation depth", async () => {
    const h = setup();
    const a = await h.conversation(),
      b = await h.conversation("conversation-2");
    const first = await h.message(a);
    expect((await h.message(b, "another-key")).status).toBe(429);
    await first.text();
    h.deps.policies.agent = structuredClone(h.deps.policies.agent);
    h.deps.policies.agent.conversation.maxDepth = 2;
    expect((await h.message(a, "next-turn-key")).status).toBe(429);
    expect(h.world.messages).toHaveLength(2);
  });
  it("expires abandoned runs without recharging the same key and fences the old runner", async () => {
    const h = setup();
    const id = await h.conversation();
    const first = await h.message(id);
    const runId = first.headers.get("x-run-id")!;
    h.world.clock.now += 100000;
    expect(await (await h.get(runId)).json()).toMatchObject({
      status: "failed",
      errorCode: "run_expired",
    });
    expect((await h.message(id)).status).toBe(409);
    const wire = events(await first.text());
    expect(wire.some((e) => e.event === "done")).toBe(false);
    expect(wire.at(-1)?.event).toBe("error");
  });
  it("reauthorizes stored citations on replay, including content/version changes", async () => {
    for (const mutation of [
      "acl",
      "deleted",
      "quarantine",
      "hash",
      "version",
    ] as const) {
      const h = setup();
      const id = await h.conversation();
      await (await h.message(id)).text();
      if (mutation === "acl")
        h.world.documents.get(DOC)!.row.visibility = "restricted";
      if (mutation === "deleted")
        h.world.documents.get(DOC)!.row.deletedAt = new Date();
      if (mutation === "quarantine")
        h.world.chunks[0]!.flags.push("injection_suspected");
      if (mutation === "hash") h.world.chunks[0]!.contentHash = "changed";
      if (mutation === "version") h.world.chunks[0]!.versionId = DOC;
      const before = h.world.calls.llm;
      expect((await h.message(id)).status, mutation).toBe(403);
      expect(h.world.calls.llm).toBe(before);
    }
  });
  it("stores abstentions without unverified drafts", async () => {
    const h = setup();
    const id = await h.conversation();
    h.world.chunks.length = 0;
    const res = await h.message(id);
    const wire = events(await res.text());
    expect(wire.at(-1)).toMatchObject({
      event: "done",
      data: { abstained: true, citations: [] },
    });
    expect(h.world.runs.get(res.headers.get("x-run-id")!)?.row.status).toBe(
      "abstained",
    );
    expect(h.world.messages.at(-1)?.content).not.toContain("Refunds");
  });
  it("sends a safe SSE error, not a done event, when metering or final persistence fails", async () => {
    for (const failure of ["queue", "database"] as const) {
      const h = setup();
      const id = await h.conversation();
      if (failure === "queue")
        h.deps.events.publish = async () => {
          throw Error("private provider details");
        };
      else {
        const factory = h.deps.backend.conversations;
        h.deps.backend.conversations = {
          forTenant: (scope) => {
            const store = factory.forTenant(scope);
            store.complete = async () => {
              throw Error("private SQL details");
            };
            return store;
          },
        };
      }
      const res = await h.message(id);
      const text = await res.text(),
        wire = events(text);
      expect(wire.at(-1)?.event).toBe("error");
      expect(wire.some((e) => e.event === "done")).toBe(false);
      expect(text).not.toContain("private");
      expect(text).not.toContain("Refunds are allowed");
      expect(h.world.runs.get(res.headers.get("x-run-id")!)?.row.status).toBe(
        "failed",
      );
      const failed = h.world.runs.get(res.headers.get("x-run-id")!)!.row;
      expect(failed.usage.llmCalls).toBeGreaterThan(0);
      expect(failed.usage.tokensIn).toBeGreaterThan(0);
      expect(failed.reservedUsage!.llmCalls).toBeGreaterThanOrEqual(
        failed.usage.llmCalls,
      );
      expect((await h.message(id)).status).toBe(409);
    }
  });
  it("does not overwrite a committed success after acknowledgement loss", async () => {
    const h = setup();
    const id = await h.conversation();
    const factory = h.deps.backend.conversations;
    h.deps.backend.conversations = {
      forTenant: (scope) => {
        const store = factory.forTenant(scope),
          complete = store.complete.bind(store);
        store.complete = async (input) => {
          await complete(input);
          throw Error("lost acknowledgement");
        };
        return store;
      },
    };
    const response = await h.message(id),
      wire = events(await response.text());
    expect(wire.at(-1)?.event).toBe("error");
    expect(
      h.world.runs.get(response.headers.get("x-run-id")!)?.row.status,
    ).toBe("done");
    expect(h.world.messages).toHaveLength(2);
    const calls = h.world.calls.llm;
    const replay = await h.message(id);
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(events(await replay.text()).at(-1)?.event).toBe("done");
    expect(h.world.calls.llm).toBe(calls);
    expect(h.world.messages).toHaveLength(2);
  });
  it("reauthorizes after final commit before releasing answer content", async () => {
    const h = setup();
    const id = await h.conversation();
    const factory = h.deps.backend.conversations;
    h.deps.backend.conversations = {
      forTenant: (scope) => {
        const store = factory.forTenant(scope),
          complete = store.complete.bind(store);
        store.complete = async (input) => {
          await complete(input);
          h.world.documents.get(DOC)!.row.visibility = "restricted";
        };
        return store;
      },
    };
    const response = await h.message(id),
      text = await response.text();
    expect(events(text).at(-1)?.event).toBe("error");
    expect(text).not.toContain("Refunds are allowed");
    expect(
      h.world.runs.get(response.headers.get("x-run-id")!)?.row.status,
    ).toBe("done");
    expect((await h.message(id)).status).toBe(403);
  });
  it("cancels a disconnected request and never persists an assistant draft", async () => {
    const h = setup();
    const id = await h.conversation();
    const controller = new AbortController();
    const response = await h.message(
      id,
      "disconnect-key",
      {},
      undefined,
      controller.signal,
    );
    controller.abort();
    const wire = await response.text();
    expect(wire).not.toContain("event: done");
    expect(h.world.messages.some((m) => m.role === "assistant")).toBe(false);
    expect(
      h.world.runs.get(response.headers.get("x-run-id")!)?.row.status,
    ).toBe("failed");
  });
});

describe("conversation memory, history and verified-output streaming", () => {
  it("feeds owned current-ACL turns as navigation, never as citable evidence", async () => {
    const prompts: string[] = [];
    const h = setup((req) => {
      prompts.push(req.prompt);
      return reply(req);
    });
    const id = await h.conversation();
    await (await h.message(id)).text();
    const before = prompts.length;
    const res = await h.message(
      id,
      "followup",
      {},
      { content: "And how long does that last?" },
    );
    const wire = events(await res.text());
    expect(wire.at(-1)).toMatchObject({
      event: "done",
      data: { abstained: false },
    });
    expect(
      prompts
        .slice(before)
        .some(
          (p) =>
            p.includes("conversationNavigation") &&
            p.includes("What is the refund policy?"),
        ),
    ).toBe(true);
    const history = await h.app.request(
      `http://api/v1/conversations/${id}/messages`,
      { headers: await headers() },
    );
    expect(history.status).toBe(200);
    expect(((await history.json()) as { turns: unknown[] }).turns).toHaveLength(
      2,
    );
  });
  it("omits revoked/version-changed turns from both history and future model input", async () => {
    const prompts: string[] = [];
    const h = setup((req) => {
      prompts.push(req.prompt);
      return reply(req);
    });
    const id = await h.conversation();
    await (await h.message(id)).text();
    h.world.chunks[0]!.contentHash = "changed-content";
    const history = await h.app.request(
      `http://api/v1/conversations/${id}/messages`,
      { headers: await headers() },
    );
    expect(await history.json()).toEqual({ turns: [] });
    const before = prompts.length;
    await (
      await h.message(id, "followup", {}, { content: "How long?" })
    ).text();
    expect(
      prompts.slice(before).every((p) => !p.includes("conversationNavigation")),
    ).toBe(true);
  });
  it("never uses another conversation's or actor's memory", async () => {
    const prompts: string[] = [];
    const h = setup((req) => {
      prompts.push(req.prompt);
      return reply(req);
    });
    const id = await h.conversation();
    await (await h.message(id)).text();
    const other = await h.conversation("other-conversation");
    const before = prompts.length;
    await (
      await h.message(other, "other-message", {}, { content: "How long?" })
    ).text();
    expect(
      prompts.slice(before).every((p) => !p.includes("conversationNavigation")),
    ).toBe(true);
    for (const identity of [
      { userId: "someone-else", role: "admin" },
      { tenantId: TENANT_B },
    ]) {
      const history = await h.app.request(
        `http://api/v1/conversations/${id}/messages`,
        { headers: await headers(identity) },
      );
      expect(history.status).toBe(404);
    }
  });
  it("deletes only owned inactive conversations, including messages/runs", async () => {
    const h = setup();
    const id = await h.conversation();
    await (await h.message(id)).text();
    const denied = await h.app.request(`http://api/v1/conversations/${id}`, {
      method: "DELETE",
      headers: await headers({ userId: "other", role: "admin" }),
    });
    expect(denied.status).toBe(404);
    expect(h.world.runs.size).toBe(1);
    const deleted = await h.app.request(`http://api/v1/conversations/${id}`, {
      method: "DELETE",
      headers: await headers(),
    });
    expect(deleted.status).toBe(204);
    expect(h.world.runs.size).toBe(0);
    expect(h.world.messages).toHaveLength(0);
    expect(h.world.audit.length).toBeGreaterThan(0); // append-only tool audit preserved
    expect(
      (
        await h.app.request(`http://api/v1/conversations/${id}/messages`, {
          headers: await headers(),
        })
      ).status,
    ).toBe(404);
  });
  it("has identical verified token concatenation on keyed replay without redispatch", async () => {
    const h = setup();
    const id = await h.conversation();
    const first = events(await (await h.message(id)).text());
    const calls = h.world.calls.llm;
    const replay = events(await (await h.message(id)).text());
    const text = (wire: AgentStreamEvent[]) =>
      wire
        .filter((e) => e.event === "token")
        .map((e) => (e.event === "token" ? e.data.text : ""))
        .join("");
    expect(text(first)).toBe(answer.answer);
    expect(text(replay)).toBe(text(first));
    expect(h.world.calls.llm).toBe(calls);
  });
});
