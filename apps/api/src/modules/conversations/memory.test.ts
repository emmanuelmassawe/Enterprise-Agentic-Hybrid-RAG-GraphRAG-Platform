import { describe, expect, it, vi } from "vitest";
import { rollingMemory, authorizedHistory, stampsMatch } from "./memory.js";
import { createTestDeps } from "../../testing/deps.js";
import {
  createWorld,
  scopeFor,
  seedDocument,
  TENANT_A,
} from "../../testing/fakes.js";
import type { ConversationStore, ConversationTurn } from "../../ports/index.js";

const DOC = "11111111-1111-4111-8111-111111111111",
  CHUNK = "22222222-2222-4222-8222-222222222222",
  VER = "33333333-3333-4333-8333-333333333333";
function setup() {
  const world = createWorld();
  seedDocument(world, {
    tenantId: TENANT_A,
    documentId: DOC,
    versionId: VER,
    title: "policy",
    chunks: [{ id: CHUNK, text: "policy", pageStart: 1 }],
  });
  const { deps } = createTestDeps({ world });
  const stamp = {
    chunkId: CHUNK,
    versionId: VER,
    contentHash: world.chunks[0]!.contentHash,
  };
  const turn: ConversationTurn = {
    runId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    question: "Prior question",
    answer: {
      answer: `A policy [${DOC}:1]`,
      citations: [{ chunkId: CHUNK, documentId: DOC, page: 1 }],
      route: "lookup",
      abstained: false,
      confidence: 0.9,
      degraded: [],
    },
    evidenceState: [stamp],
  };
  const history = vi.fn(async () => [turn]);
  const store = { history } as unknown as ConversationStore;
  return {
    deps,
    world,
    turn,
    history,
    store,
    scope: scopeFor(),
    policy: deps.policies.agent.conversation,
  };
}
describe("ACL-aware extractive rolling conversation memory", () => {
  it("re-authorizes tenant/current ACL and keeps provenance without stale citation markers", async () => {
    const h = setup();
    const turns = await authorizedHistory(
      h.deps,
      h.scope,
      h.store,
      crypto.randomUUID(),
    );
    expect(turns).toHaveLength(1);
    const memory = rollingMemory(turns, h.policy);
    expect(memory.text).toContain("Prior question");
    expect(memory.text).not.toContain(DOC);
    expect(memory.stamps).toEqual(h.turn.evidenceState);
  });
  it.each(["inactive", "quarantined", "hash", "version", "acl", "tenant"])(
    "drops the whole dependent turn after %s change",
    async (mode) => {
      const h = setup();
      const c = h.world.chunks[0]!;
      if (mode === "inactive") c.isActive = false;
      if (mode === "quarantined") c.flags = ["injection_suspected"];
      if (mode === "hash") c.contentHash = "new";
      if (mode === "version") c.versionId = crypto.randomUUID();
      if (mode === "tenant") c.tenantId = crypto.randomUUID();
      if (mode === "acl") {
        const d = h.world.documents.get(DOC)!;
        d.row.visibility = "restricted";
      }
      expect(
        await authorizedHistory(h.deps, h.scope, h.store, crypto.randomUUID()),
      ).toEqual([]);
    },
  );
  it("fails closed when hydration is unavailable rather than sending stored plaintext", async () => {
    const h = setup();
    h.deps.backend.hydrator.forTenant = () => ({
      hydrate: async () => {
        throw new Error("database failed");
      },
    });
    await expect(
      authorizedHistory(h.deps, h.scope, h.store, crypto.randomUUID()),
    ).rejects.toThrow();
  });
  it("compresses older turns with bounded recent-priority memory and no model I/O", () => {
    const h = setup();
    const turns = Array.from({ length: 24 }, (_, i) => ({
      ...h.turn,
      question: `question-${i} ` + "q".repeat(900),
      answer: { ...h.turn.answer, answer: `answer-${i} ` + "a".repeat(900) },
    }));
    const result = rollingMemory(turns, h.policy);
    expect(result.text.length).toBeLessThanOrEqual(h.policy.memoryChars);
    const parsed = JSON.parse(result.text) as {
      recentTurns: unknown[];
      olderTurnExtracts: unknown[];
    };
    expect(parsed.recentTurns).toHaveLength(h.policy.recentTurns);
    expect(parsed.olderTurnExtracts.length).toBeGreaterThan(0);
    expect(JSON.stringify(parsed.olderTurnExtracts).length).toBeLessThanOrEqual(
      h.policy.summaryChars + 2,
    );
    expect(result.stamps).toHaveLength(1);
    expect(h.world.calls.llm).toBe(0);
  });
  it("cannot retain transitive dependencies whose stamps no longer match", async () => {
    const h = setup();
    h.turn.evidenceState.push({
      chunkId: crypto.randomUUID(),
      versionId: VER,
      contentHash: "unavailable-parent-memory",
    });
    expect(
      await authorizedHistory(h.deps, h.scope, h.store, crypto.randomUUID()),
    ).toEqual([]);
    expect(stampsMatch([], [])).toBe(false);
  });
  it("omits missing-provenance and over-budget memory rather than weakening checks", async () => {
    const h = setup();
    h.turn.evidenceState = [];
    expect(
      await authorizedHistory(h.deps, h.scope, h.store, crypto.randomUUID()),
    ).toEqual([]);
    h.turn.evidenceState = Array.from({ length: 129 }, () => ({
      chunkId: crypto.randomUUID(),
      versionId: VER,
      contentHash: "x",
    }));
    expect(
      await authorizedHistory(h.deps, h.scope, h.store, crypto.randomUUID()),
    ).toEqual([]);
  });
});
