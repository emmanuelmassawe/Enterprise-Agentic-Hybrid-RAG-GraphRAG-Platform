import { describe, it, expect } from "vitest";
import {
  evaluateActionPolicy,
  canonicalActionPayload,
  actionPayloadHash,
  assertApprovalExecutable,
  type HitlRules,
  type ActionRisk,
} from "./hitl.js";
const rules: HitlRules = {
  tiers: ["T0", "T1", "T2", "T3"].map((tier, i) => ({
    tier,
    requiresApproval: i >= 2,
    requiresSecondApprover: i === 3,
    requiresStepUpAuth: i === 3,
    expiryHours: i === 3 ? 4 : 24,
  })),
  readOnlyTools: {
    search_knowledge: "T0",
    graph_explore: "T0",
    get_chunks: "T0",
    list_documents: "T0",
  },
  escalation: {
    guardFlag: true,
    injectionSuspected: true,
    firstTimeRecipient: true,
    externalDomain: true,
    bulkThreshold: 10,
    lowConfidence: true,
  },
};
const safe: ActionRisk = {
  guardFlag: false,
  injectionSuspected: false,
  firstTimeRecipient: false,
  externalDomain: false,
  bulkItems: 1,
  lowConfidence: false,
};
describe("HITL policy foundations (no dispatch)", () => {
  it.each([
    ["search_knowledge", "T0"],
    ["draft_email", "T1"],
    ["send_email", "T2"],
    ["request_document_deletion", "T3"],
  ])("assigns trusted tool %s minimum %s", (tool, tier) => {
    expect(evaluateActionPolicy(tool!, rules, safe, 0).tier).toBe(tier);
  });
  it.each([
    "guardFlag",
    "injectionSuspected",
    "firstTimeRecipient",
    "externalDomain",
    "lowConfidence",
  ])("escalates but never down on %s", (flag) => {
    expect(
      evaluateActionPolicy("send_email", rules, { ...safe, [flag]: true }, 0)
        .tier,
    ).toBe("T3");
    expect(
      evaluateActionPolicy(
        "request_document_deletion",
        rules,
        { ...safe, [flag]: true },
        0,
      ).tier,
    ).toBe("T3");
  });
  it("escalates bulk and rejects unknown tools/configuration", () => {
    expect(
      evaluateActionPolicy("draft_email", rules, { ...safe, bulkItems: 11 }, 0)
        .tier,
    ).toBe("T2");
    for (const tool of ["fetch_url", "__proto__", "constructor"])
      expect(() => evaluateActionPolicy(tool, rules, safe, 0)).toThrow();
    expect(() =>
      evaluateActionPolicy("send_email", { ...rules, tiers: [] }, safe, 0),
    ).toThrow();
  });
  it("cannot disable mandatory T2/T3 controls with policy booleans", () => {
    const weak = {
      ...rules,
      tiers: rules.tiers.map((t) => ({
        ...t,
        requiresApproval: false,
        requiresSecondApprover: false,
        requiresStepUpAuth: false,
      })),
    };
    expect(
      evaluateActionPolicy("send_email", weak, safe, 0).requiresApproval,
    ).toBe(true);
    const decision = evaluateActionPolicy(
      "request_document_deletion",
      weak,
      safe,
      0,
    );
    expect([
      decision.requiresApproval,
      decision.requiresSecondApprover,
      decision.requiresStepUpAuth,
    ]).toEqual([true, true, true]);
  });
  it("canonicalizes and domain-binds payload hashes", async () => {
    expect(canonicalActionPayload({ b: [2], a: 1 })).toBe(
      canonicalActionPayload({ a: 1, b: [2] }),
    );
    expect(await actionPayloadHash("A", "send_email", { x: 1 })).not.toBe(
      await actionPayloadHash("B", "send_email", { x: 1 }),
    );
  });
  it.each([
    undefined,
    NaN,
    Infinity,
    new Date(),
    new Array(2),
    { x: undefined },
    JSON.parse('{"__proto__":1}'),
    "x".repeat(65537),
  ])("rejects noncanonical or oversized payload", (payload) => {
    expect(() => canonicalActionPayload(payload)).toThrow();
  });
  it("rejects cycles/getters without invoking them", () => {
    const cycle: Record<string, unknown> = {};
    cycle.x = cycle;
    expect(() => canonicalActionPayload(cycle)).toThrow();
    let called = false;
    expect(() =>
      canonicalActionPayload({
        get secret() {
          called = true;
          return "x";
        },
      }),
    ).toThrow();
    expect(called).toBe(false);
  });
  async function approved() {
    const payload = { documentId: "synthetic" };
    const decision = evaluateActionPolicy(
      "request_document_deletion",
      rules,
      safe,
      0,
    );
    return {
      tenantId: "A",
      approvalTenantId: "A",
      status: "approved",
      storedHash: await actionPayloadHash(
        "A",
        "request_document_deletion",
        payload,
      ),
      tool: "request_document_deletion" as const,
      payload,
      decision,
      requesterId: "requester",
      approvers: [
        { userId: "first", role: "admin", stepUpVerified: true },
        { userId: "second", role: "owner", stepUpVerified: true },
      ],
      storedExpiresAt: decision.expiresAt,
      now: 1,
    };
  }
  it("validates approved exact-payload evidence only", async () => {
    await expect(
      assertApprovalExecutable(await approved()),
    ).resolves.toBeUndefined();
  });
  it("denies tampering, expiry, wrong tenant, states, self/duplicate approvers and fake step-up", async () => {
    const input = await approved();
    const patches = [
      { payload: { documentId: "changed" } },
      { status: "pending" },
      { status: "executed" },
      { now: input.storedExpiresAt },
      { approvalTenantId: "B" },
      { approvers: [input.approvers[0]!] },
      { requesterId: "first" },
      { approvers: [input.approvers[0]!, input.approvers[0]!] },
      {
        approvers: input.approvers.map((p) => ({
          ...p,
          stepUpVerified: false,
        })),
      },
      { approvers: input.approvers.map((p) => ({ ...p, role: "member" })) },
    ];
    for (const patch of patches)
      await expect(
        assertApprovalExecutable({ ...input, ...patch }),
      ).rejects.toThrow("action_policy_denied");
  });
});
