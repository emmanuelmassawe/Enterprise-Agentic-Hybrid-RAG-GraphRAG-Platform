import {
  ConversationError,
  type ConversationRow,
  type ConversationStore,
  type StoredAgentRun,
  type TenantScope,
} from "../ports/index.js";
import type { FakeWorld } from "./fakes.js";

export interface FakeConversation {
  tenantId: string;
  userId: string;
  row: ConversationRow;
}
export interface FakeRun {
  tenantId: string;
  userId: string;
  row: StoredAgentRun;
}
export interface FakeMessage {
  id: string;
  tenantId: string;
  conversationId: string;
  runId: string;
  role: "user" | "assistant";
  content: string;
  citations: unknown[];
}

/** Atomic methods do not yield between checking and mutating shared state.
 * Real PostgreSQL serialization/rollback is separately tested in DB CI.
 */
export class FakeConversationStore implements ConversationStore {
  constructor(
    private readonly world: FakeWorld,
    private readonly scope: TenantScope,
  ) {}
  private owns(row: { tenantId: string; userId: string } | undefined): boolean {
    return (
      !!row &&
      row.tenantId === this.scope.tenantId &&
      row.userId === this.scope.userId
    );
  }
  private conversation(id: string) {
    const row = this.world.conversations.get(id);
    return this.owns(row) ? row!.row : null;
  }
  private run(id: string) {
    const row = this.world.runs.get(id);
    return this.owns(row) && this.conversation(row!.row.conversationId)
      ? row!.row
      : null;
  }
  private expire() {
    for (const record of this.world.runs.values())
      if (
        this.owns(record) &&
        record.row.status === "running" &&
        (!record.row.leaseExpiresAt ||
          Date.parse(record.row.leaseExpiresAt) <= this.world.clock.now)
      ) {
        record.row.usage.usageEstimated = true;
        record.row.status = "failed";
        record.row.errorCode = "run_expired";
        record.row.leaseExpiresAt = null;
      }
  }
  async create(input: Parameters<ConversationStore["create"]>[0]) {
    const existing = this.world.conversations.get(input.id);
    if (existing) {
      if (!this.owns(existing)) throw new ConversationError("not_found");
      if (existing.row.requestSha256 !== input.requestSha256)
        throw new ConversationError("conflict");
      return structuredClone(existing.row);
    }
    const row = {
      id: input.id,
      title: input.title,
      requestSha256: input.requestSha256,
      createdAt: new Date(this.world.clock.now).toISOString(),
    };
    this.world.conversations.set(input.id, {
      tenantId: this.scope.tenantId,
      userId: this.scope.userId,
      row,
    });
    return structuredClone(row);
  }
  async get(id: string) {
    return structuredClone(this.conversation(id));
  }
  async begin(input: Parameters<ConversationStore["begin"]>[0]) {
    if (!this.conversation(input.conversationId))
      throw new ConversationError("not_found");
    this.expire();
    const existing = this.world.runs.get(input.id);
    if (existing) {
      const run = this.run(input.id);
      if (!run) throw new ConversationError("not_found");
      if (
        run.conversationId !== input.conversationId ||
        run.requestSha256 !== input.requestSha256
      )
        throw new ConversationError("conflict");
      return { created: false, run: structuredClone(run) };
    }
    const active = [...this.world.runs.values()].filter(
      (record) => this.owns(record) && record.row.status === "running",
    );
    if (
      active.some(
        (record) => record.row.conversationId === input.conversationId,
      )
    )
      throw new ConversationError("conflict");
    if (active.length >= input.maxConcurrentRuns)
      throw new ConversationError("rate_limited");
    const depth = this.world.messages.filter(
      (m) =>
        m.tenantId === this.scope.tenantId &&
        m.conversationId === input.conversationId,
    ).length;
    if (depth + 2 > input.maxDepth)
      throw new ConversationError("budget_exceeded");
    const run: StoredAgentRun = {
      id: input.id,
      conversationId: input.conversationId,
      requestSha256: input.requestSha256,
      status: "running",
      route: null,
      createdAt: new Date(this.world.clock.now).toISOString(),
      leaseExpiresAt: new Date(
        this.world.clock.now + input.leaseMs,
      ).toISOString(),
      errorCode: null,
      traces: [],
      toolEvents: [],
      guardStats: { tier0Ms: 0, tier1Invoked: false },
      latencyMs: null,
      usage: {
        llmCalls: 0,
        tokensIn: 0,
        tokensOut: 0,
        costMicroUsd: 0,
        usageEstimated: false,
      },
      result: null,
      evidenceState: [],
      reservedUsage: null,
    };
    this.world.runs.set(run.id, {
      tenantId: this.scope.tenantId,
      userId: this.scope.userId,
      row: run,
    });
    this.world.messages.push({
      id: input.userMessageId,
      tenantId: this.scope.tenantId,
      conversationId: input.conversationId,
      runId: input.id,
      role: "user",
      content: input.content,
      citations: [],
    });
    return { created: true, run: structuredClone(run) };
  }
  async history(conversationId: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new ConversationError("validation_failed");
    if (!this.conversation(conversationId))
      throw new ConversationError("not_found");
    return [...this.world.runs.values()]
      .filter(
        (r) =>
          this.owns(r) &&
          r.row.conversationId === conversationId &&
          r.row.status === "done" &&
          r.row.result,
      )
      .sort(
        (a, b) =>
          b.row.createdAt.localeCompare(a.row.createdAt) ||
          b.row.id.localeCompare(a.row.id),
      )
      .slice(0, limit)
      .map((r) => ({
        runId: r.row.id,
        createdAt: r.row.createdAt,
        question:
          this.world.messages.find(
            (m) => m.runId === r.row.id && m.role === "user",
          )?.content ?? "",
        answer: structuredClone(r.row.result!),
        evidenceState: structuredClone(r.row.evidenceState),
      }));
  }
  async delete(conversationId: string) {
    if (!this.conversation(conversationId))
      throw new ConversationError("not_found");
    this.expire();
    if (
      [...this.world.runs.values()].some(
        (r) =>
          this.owns(r) &&
          r.row.conversationId === conversationId &&
          r.row.status === "running",
      )
    )
      throw new ConversationError("conflict");
    for (const [id, r] of this.world.runs)
      if (this.owns(r) && r.row.conversationId === conversationId)
        this.world.runs.delete(id);
    this.world.messages = this.world.messages.filter(
      (m) =>
        m.tenantId !== this.scope.tenantId ||
        m.conversationId !== conversationId,
    );
    this.world.audit.push({
      tenantId: this.scope.tenantId,
      actor: this.scope.userId,
      action: "conversation.delete",
      targetType: "conversation",
      targetId: conversationId,
      meta: {},
    });
    this.world.conversations.delete(conversationId);
  }
  async getRun(id: string) {
    this.expire();
    return structuredClone(this.run(id));
  }
  private running(id: string) {
    this.expire();
    const run = this.run(id);
    if (!run || run.status !== "running")
      throw new ConversationError("conflict", id);
    return run;
  }
  async recordStep(
    id: string,
    step: Parameters<ConversationStore["recordStep"]>[1],
  ) {
    const run = this.running(id);
    if (run.traces.some((s) => s.idx === step.idx))
      throw new ConversationError("conflict", id);
    run.traces.push(structuredClone(step));
  }
  async recordToolEvent(
    id: string,
    event: Parameters<ConversationStore["recordToolEvent"]>[1],
  ) {
    const run = this.running(id);
    if (run.toolEvents.length >= 64)
      throw new ConversationError("conflict", id);
    run.toolEvents.push(structuredClone(event));
  }
  async complete(input: Parameters<ConversationStore["complete"]>[0]) {
    const run = this.running(input.runId);
    if (this.world.messages.some((m) => m.id === input.assistantMessageId))
      throw new ConversationError("conflict", run.id);
    Object.assign(run, {
      guardStats: input.guardStats ?? { tier0Ms: 0, tier1Invoked: false },
      latencyMs: input.latencyMs,
      status: input.answer.abstained ? "abstained" : "done",
      route: input.answer.route,
      result: structuredClone(input.answer),
      degraded: [...input.answer.degraded],
      evidenceState: structuredClone(input.evidenceState),
      usage: structuredClone(input.usage),
      reservedUsage: structuredClone(input.reservedUsage),
      leaseExpiresAt: null,
    });
    this.world.messages.push({
      id: input.assistantMessageId,
      tenantId: this.scope.tenantId,
      conversationId: run.conversationId,
      runId: run.id,
      role: "assistant",
      content: input.answer.answer,
      citations: structuredClone(input.answer.citations),
    });
  }
  async fail(
    id: string,
    code: "run_failed" | "cancelled",
    accounting?: Parameters<ConversationStore["fail"]>[2],
  ) {
    const run = this.run(id);
    if (run?.status === "running") {
      run.status = "failed";
      run.errorCode = code;
      run.leaseExpiresAt = null;
      if (accounting) {
        run.usage = structuredClone(accounting.usage);
        run.reservedUsage = structuredClone(accounting.reservedUsage);
        run.degraded = structuredClone(
          accounting.degraded ?? run.degraded ?? [],
        );
      } else run.usage.usageEstimated = true;
    }
  }
}
