import { sql, type Kysely } from "kysely";
import { z } from "zod";
import {
  AgentAnswerSchema,
  AgentToolEventSchema,
  AGENT_RUN_STATUSES,
  DEGRADED_STEPS,
  RETRIEVAL_ROUTES,
} from "@platform/contracts";
import { agentStepKind } from "@platform/core";
import {
  ConversationError,
  type ConversationRow,
  type ConversationStore,
  type ConversationStoreFactory,
  type StoredAgentRun,
  type TenantScope,
} from "../../../ports/index.js";
import type { Database } from "../schema.js";
import { withTenant, type TenantDb } from "../tenant.js";

const Count = z.coerce.number().int().nonnegative().safe();
const State = z.enum([
  "route",
  "retrieve",
  "grade",
  "rewrite",
  "synthesize",
  "verify",
  "revise",
  "done",
  "abstain",
]);
const Evidence = z.array(
  z.object({
    chunkId: z.string().uuid(),
    versionId: z.string().uuid(),
    contentHash: z.string(),
  }),
);
const Reservation = z.object({
  steps: Count,
  retrievalRounds: Count,
  llmCalls: Count,
  inputTokens: Count,
  toolCalls: Count,
  costMicroUsd: Count,
});
function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}
function conversation(row: Record<string, unknown>): ConversationRow {
  return {
    id: String(row.id),
    title: row.title == null ? null : String(row.title),
    createdAt: iso(row.created_at),
    requestSha256: String(row.request_sha256 ?? ""),
  };
}

class NeonConversationStore implements ConversationStore {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
  ) {}
  private tx<T>(fn: (tx: TenantDb) => Promise<T>): Promise<T> {
    return withTenant(this.db, this.scope.tenantId, fn);
  }
  /** Auth-provider IDs must resolve to exactly ONE tenant-local identity. Never
   * auto-provision users here or cast an external Clerk subject to a UUID.
   */
  private async owner(tx: TenantDb): Promise<string | null> {
    const rows = await sql<{
      id: string;
    }>`select id from users where tenant_id = ${this.scope.tenantId} and (id::text = ${this.scope.userId} or external_user_id = ${this.scope.userId}) limit 2`.execute(
      tx,
    );
    return rows.rows.length === 1 ? rows.rows[0]!.id : null;
  }
  private async findConversation(
    tx: TenantDb,
    id: string,
    owner: string,
  ): Promise<ConversationRow | null> {
    const rows = await sql<
      Record<string, unknown>
    >`select * from conversations where id = ${id}::uuid and tenant_id = ${this.scope.tenantId} and user_id = ${owner}::uuid`.execute(
      tx,
    );
    return rows.rows[0] ? conversation(rows.rows[0]) : null;
  }
  private async expire(tx: TenantDb, owner: string): Promise<void> {
    await sql`update agent_runs set status = 'failed', error_code = 'run_expired', usage_estimated = true, lease_expires_at = null where tenant_id = ${this.scope.tenantId} and user_id = ${owner}::uuid and status = 'running' and (lease_expires_at is null or lease_expires_at <= clock_timestamp())`.execute(
      tx,
    );
  }
  private async findRun(
    tx: TenantDb,
    id: string,
    owner: string,
  ): Promise<StoredAgentRun | null> {
    const rows = await sql<
      Record<string, unknown>
    >`select r.* from agent_runs r join conversations c on c.id = r.conversation_id and c.tenant_id = r.tenant_id where r.id = ${id}::uuid and r.tenant_id = ${this.scope.tenantId} and r.user_id = ${owner}::uuid and c.user_id = ${owner}::uuid`.execute(
      tx,
    );
    const row = rows.rows[0];
    if (!row) return null;
    const steps = await sql<
      Record<string, unknown>
    >`select idx, latency_ms, summary from agent_steps where run_id = ${id}::uuid and tenant_id = ${this.scope.tenantId} order by idx`.execute(
      tx,
    );
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      requestSha256: String(row.request_sha256 ?? ""),
      status: z.enum(AGENT_RUN_STATUSES).parse(row.status),
      degraded: z.array(z.enum(DEGRADED_STEPS)).parse(row.degraded ?? []),
      route: z.enum(RETRIEVAL_ROUTES).nullable().parse(row.route),
      createdAt: iso(row.created_at),
      leaseExpiresAt: row.lease_expires_at ? iso(row.lease_expires_at) : null,
      errorCode: row.error_code == null ? null : String(row.error_code),
      toolEvents: z
        .array(AgentToolEventSchema)
        .max(64)
        .parse(row.tool_events ?? []),
      guardStats: z
        .object({ tier0Ms: Count, tier1Invoked: z.boolean() })
        .parse(row.guard_stats ?? { tier0Ms: 0, tier1Invoked: false }),
      latencyMs: row.latency_ms == null ? null : Count.parse(row.latency_ms),
      traces: steps.rows.map((s) => {
        const summary = z
          .object({
            state: State.exclude(["done", "abstain"]),
            evidenceCount: Count,
            nextState: State,
            stopReason: z.string().optional(),
          })
          .parse(s.summary);
        return {
          idx: Count.parse(s.idx),
          kind: agentStepKind(summary.state),
          state: summary.state,
          latencyMs: Count.parse(s.latency_ms ?? 0),
          summary: {
            evidenceCount: summary.evidenceCount,
            nextState: summary.nextState,
            ...(summary.stopReason ? { stopReason: summary.stopReason } : {}),
          },
        };
      }),
      usage: {
        llmCalls: Count.parse(row.llm_calls),
        tokensIn: Count.parse(row.tokens_in),
        tokensOut: Count.parse(row.tokens_out),
        costMicroUsd: Count.parse(row.cost_micro_usd),
        usageEstimated: row.usage_estimated === true,
      },
      result: row.result == null ? null : AgentAnswerSchema.parse(row.result),
      evidenceState: Evidence.parse(row.evidence_state ?? []),
      reservedUsage:
        row.reserved_usage == null
          ? null
          : Reservation.parse(row.reserved_usage),
    };
  }
  async create(input: Parameters<ConversationStore["create"]>[0]) {
    return this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner) throw new ConversationError("forbidden");
      await sql`insert into conversations (id, tenant_id, user_id, title, request_sha256) values (${input.id}::uuid, ${this.scope.tenantId}, ${owner}::uuid, ${input.title}, ${input.requestSha256}) on conflict (id) do nothing`.execute(
        tx,
      );
      const row = await this.findConversation(tx, input.id, owner);
      if (!row) throw new ConversationError("not_found");
      if (row.requestSha256 !== input.requestSha256)
        throw new ConversationError("conflict");
      return row;
    });
  }
  async get(id: string) {
    return this.tx(async (tx) => {
      const owner = await this.owner(tx);
      return owner ? this.findConversation(tx, id, owner) : null;
    });
  }
  async begin(input: Parameters<ConversationStore["begin"]>[0]) {
    return this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner) throw new ConversationError("not_found");
      // Transaction-scoped per-user lock serializes admission across isolates.
      // A hash collision only serializes unrelated users; it cannot grant access.
      await sql`select pg_advisory_xact_lock(hashtextextended(${`${this.scope.tenantId}:${owner}`}, 0))`.execute(
        tx,
      );
      if (!(await this.findConversation(tx, input.conversationId, owner)))
        throw new ConversationError("not_found");
      await this.expire(tx, owner);
      const existing = await this.findRun(tx, input.id, owner);
      if (existing) {
        if (
          existing.conversationId !== input.conversationId ||
          existing.requestSha256 !== input.requestSha256
        )
          throw new ConversationError("conflict");
        return { created: false, run: existing };
      }
      const active = await sql<{
        count: string;
        in_conversation: boolean;
      }>`select count(*)::text as count, coalesce(bool_or(conversation_id = ${input.conversationId}::uuid), false) as in_conversation from agent_runs where tenant_id = ${this.scope.tenantId} and user_id = ${owner}::uuid and status = 'running'`.execute(
        tx,
      );
      if (active.rows[0]?.in_conversation)
        throw new ConversationError("conflict");
      if (Number(active.rows[0]?.count ?? 0) >= input.maxConcurrentRuns)
        throw new ConversationError("rate_limited");
      const depth = await sql<{
        count: string;
      }>`select count(*)::text as count from messages where tenant_id = ${this.scope.tenantId} and conversation_id = ${input.conversationId}::uuid`.execute(
        tx,
      );
      if (Number(depth.rows[0]?.count ?? 0) + 2 > input.maxDepth)
        throw new ConversationError("budget_exceeded");
      await sql`insert into agent_runs (id, tenant_id, user_id, conversation_id, request_sha256, lease_expires_at, prompt_version) values (${input.id}::uuid, ${this.scope.tenantId}, ${owner}::uuid, ${input.conversationId}::uuid, ${input.requestSha256}, clock_timestamp() + ${input.leaseMs} * interval '1 millisecond', ${input.promptVersion})`.execute(
        tx,
      );
      await sql`insert into messages (id, tenant_id, conversation_id, run_id, role, content) values (${input.userMessageId}::uuid, ${this.scope.tenantId}, ${input.conversationId}::uuid, ${input.id}::uuid, 'user', ${input.content})`.execute(
        tx,
      );
      const run = await this.findRun(tx, input.id, owner);
      if (!run) throw new Error("run_insert_missing");
      return { created: true, run };
    });
  }
  async history(conversationId: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new ConversationError("validation_failed");
    return this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner || !(await this.findConversation(tx, conversationId, owner)))
        throw new ConversationError("not_found");
      const rows = await sql<Record<string, unknown>>`
        select r.id, r.created_at, r.result, r.evidence_state, m.content as question
        from agent_runs r
        join conversations c on c.id = r.conversation_id and c.tenant_id = r.tenant_id
        join messages m on m.run_id = r.id and m.tenant_id = r.tenant_id and m.conversation_id = c.id and m.role = 'user'
        where r.tenant_id = ${this.scope.tenantId} and c.user_id = ${owner}::uuid and r.user_id = ${owner}::uuid
          and c.id = ${conversationId}::uuid and r.status = 'done' and r.result is not null
        order by r.created_at desc, r.id desc limit ${limit}`.execute(tx);
      return rows.rows.map((row) => ({
        runId: String(row.id),
        createdAt: iso(row.created_at),
        question: String(row.question),
        answer: AgentAnswerSchema.parse(row.result),
        evidenceState: Evidence.parse(row.evidence_state),
      }));
    });
  }
  async delete(conversationId: string) {
    await this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner) throw new ConversationError("not_found");
      await sql`select pg_advisory_xact_lock(hashtextextended(${`${this.scope.tenantId}:${owner}`}, 0))`.execute(
        tx,
      );
      if (!(await this.findConversation(tx, conversationId, owner)))
        throw new ConversationError("not_found");
      await this.expire(tx, owner);
      const active =
        await sql`select id from agent_runs where tenant_id = ${this.scope.tenantId} and user_id = ${owner}::uuid and conversation_id = ${conversationId}::uuid and status = 'running' limit 1`.execute(
          tx,
        );
      if (active.rows.length) throw new ConversationError("conflict");
      await sql`insert into audit_log (tenant_id, actor, action, target_type, target_id, meta) values (${this.scope.tenantId}, ${this.scope.userId}, 'conversation.delete', 'conversation', ${conversationId}, '{}'::jsonb)`.execute(
        tx,
      );
      await sql`delete from agent_runs where tenant_id = ${this.scope.tenantId} and user_id = ${owner}::uuid and conversation_id = ${conversationId}::uuid`.execute(
        tx,
      );
      await sql`delete from conversations where tenant_id = ${this.scope.tenantId} and user_id = ${owner}::uuid and id = ${conversationId}::uuid`.execute(
        tx,
      );
    });
  }
  async getRun(id: string) {
    return this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner) return null;
      await this.expire(tx, owner);
      return this.findRun(tx, id, owner);
    });
  }
  async recordStep(
    runId: string,
    step: Parameters<ConversationStore["recordStep"]>[1],
  ) {
    await this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner) throw new ConversationError("not_found");
      const inserted =
        await sql`insert into agent_steps (tenant_id, run_id, idx, kind, latency_ms, summary)
        select r.tenant_id, r.id, ${step.idx}, ${step.kind}, ${step.latencyMs}, ${JSON.stringify({ ...step.summary, state: step.state })}::jsonb
        from agent_runs r join conversations c on c.id = r.conversation_id and c.tenant_id = r.tenant_id
        where r.id = ${runId}::uuid and r.tenant_id = ${this.scope.tenantId} and r.user_id = ${owner}::uuid and c.user_id = ${owner}::uuid and r.status = 'running' and r.lease_expires_at > clock_timestamp()
        on conflict (run_id, idx) do nothing returning id`.execute(tx);
      if (inserted.rows.length !== 1)
        throw new ConversationError("conflict", runId);
    });
  }
  async recordToolEvent(
    runId: string,
    event: Parameters<ConversationStore["recordToolEvent"]>[1],
  ) {
    const validated = AgentToolEventSchema.parse(event);
    await this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner) throw new ConversationError("not_found");
      const updated =
        await sql`update agent_runs r set tool_events = r.tool_events || ${JSON.stringify([validated])}::jsonb
        where r.id = ${runId}::uuid and r.tenant_id = ${this.scope.tenantId} and r.user_id = ${owner}::uuid and r.status = 'running' and r.lease_expires_at > clock_timestamp()
          and jsonb_array_length(r.tool_events) < 64
          and exists (select 1 from conversations c where c.id = r.conversation_id and c.tenant_id = r.tenant_id and c.user_id = ${owner}::uuid) returning id`.execute(
          tx,
        );
      if (updated.rows.length !== 1)
        throw new ConversationError("conflict", runId);
    });
  }
  async complete(input: Parameters<ConversationStore["complete"]>[0]) {
    await this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner) throw new ConversationError("not_found");
      // Conditional UPDATE locks the run and fences expired/stale completions.
      const updated =
        await sql`update agent_runs r set guard_stats = ${JSON.stringify(input.guardStats ?? { tier0Ms: 0, tier1Invoked: false })}::jsonb, status = ${input.answer.abstained ? "abstained" : "done"}, route = ${input.answer.route}, result = ${JSON.stringify(input.answer)}::jsonb, evidence_state = ${JSON.stringify(input.evidenceState)}::jsonb, reserved_usage = ${JSON.stringify(input.reservedUsage)}::jsonb, llm_calls = ${input.usage.llmCalls}, tokens_in = ${input.usage.tokensIn}, tokens_out = ${input.usage.tokensOut}, cost_micro_usd = ${input.usage.costMicroUsd}, usage_estimated = ${input.usage.usageEstimated}, steps = ${input.reservedUsage.steps}, latency_ms = ${input.latencyMs}, degraded = ${input.answer.degraded}::text[], lease_expires_at = null
        where r.id = ${input.runId}::uuid and r.tenant_id = ${this.scope.tenantId} and r.user_id = ${owner}::uuid and r.status = 'running' and r.lease_expires_at > clock_timestamp() and exists (select 1 from conversations c where c.id = r.conversation_id and c.tenant_id = r.tenant_id and c.user_id = ${owner}::uuid) returning r.conversation_id`.execute(
          tx,
        );
      const row = updated.rows[0] as { conversation_id: string } | undefined;
      if (!row) throw new ConversationError("conflict", input.runId);
      await sql`insert into messages (id, tenant_id, conversation_id, run_id, role, content, citations) values (${input.assistantMessageId}::uuid, ${this.scope.tenantId}, ${row.conversation_id}::uuid, ${input.runId}::uuid, 'assistant', ${input.answer.answer}, ${JSON.stringify(input.answer.citations)}::jsonb)`.execute(
        tx,
      );
    });
  }
  async fail(
    runId: string,
    code: "run_failed" | "cancelled",
    accounting?: Parameters<ConversationStore["fail"]>[2],
  ) {
    await this.tx(async (tx) => {
      const owner = await this.owner(tx);
      if (!owner) return;
      await sql`update agent_runs r set status = 'failed', error_code = ${code}, lease_expires_at = null,
        usage_estimated = ${accounting?.usage.usageEstimated ?? true},
        degraded = coalesce(${accounting?.degraded ?? null}::text[], r.degraded),
        llm_calls = coalesce(${accounting?.usage.llmCalls ?? null}::int, r.llm_calls),
        tokens_in = coalesce(${accounting?.usage.tokensIn ?? null}::int, r.tokens_in),
        tokens_out = coalesce(${accounting?.usage.tokensOut ?? null}::int, r.tokens_out),
        cost_micro_usd = coalesce(${accounting?.usage.costMicroUsd ?? null}::bigint, r.cost_micro_usd),
        reserved_usage = coalesce(${accounting ? JSON.stringify(accounting.reservedUsage) : null}::jsonb, r.reserved_usage)
        where r.id = ${runId}::uuid and r.tenant_id = ${this.scope.tenantId} and r.user_id = ${owner}::uuid and r.status = 'running' and exists (select 1 from conversations c where c.id = r.conversation_id and c.tenant_id = r.tenant_id and c.user_id = ${owner}::uuid)`.execute(
        tx,
      );
    });
  }
}
export function createNeonConversationStoreFactory(
  db: Kysely<Database>,
): ConversationStoreFactory {
  return { forTenant: (scope) => new NeonConversationStore(db, scope) };
}
