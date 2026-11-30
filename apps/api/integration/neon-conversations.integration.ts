import { sqlTestTarget } from "./test-target.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createNeonMaintenanceFactory } from "../src/adapters/neon/stores/maintenance.js";
import { createNeonConversationStoreFactory } from "../src/adapters/neon/stores/conversations.js";
import type { Database } from "../src/adapters/neon/schema.js";
import type { ConversationStore, TenantScope } from "../src/ports/index.js";

// No URL literals or logged driver errors. This suite is explicitly opted into
// by scripts/neon-test.sh or isolated PostgreSQL CI; never ordinary unit tests.
const tenant = randomUUID(),
  otherTenant = randomUUID();
const user = randomUUID(),
  peer = randomUUID(),
  outsider = randomUUID();
const scope: TenantScope = {
  tenantId: tenant,
  userId: user,
  role: "admin",
  roles: ["admin"],
  plan: "pro",
  requestId: "neon-test",
};
let owner: pg.Pool;
let db1: Kysely<Database>, db2: Kysely<Database>;
let first: ConversationStore, second: ConversationStore;
let conversation: string;
const answer = {
  answer: "Insufficient evidence.",
  citations: [],
  route: "lookup" as const,
  confidence: 0,
  abstained: true,
  degraded: [],
};
const usage = {
  llmCalls: 2,
  tokensIn: 100,
  tokensOut: 5,
  costMicroUsd: 40,
  usageEstimated: false,
};
const reservedUsage = {
  steps: 3,
  retrievalRounds: 1,
  llmCalls: 2,
  inputTokens: 1000,
  toolCalls: 0,
  costMicroUsd: 2000,
};
function admission(conversationId = conversation) {
  return {
    id: randomUUID(),
    conversationId,
    userMessageId: randomUUID(),
    content: "Neon race test",
    requestSha256: "a".repeat(64),
    promptVersion: "integration-test",
    maxDepth: 200,
    maxConcurrentRuns: 1,
    leaseMs: 75000,
  };
}
function completion(runId: string, assistantMessageId = randomUUID()) {
  return {
    runId,
    assistantMessageId,
    answer,
    evidenceState: [],
    usage,
    reservedUsage,
    latencyMs: 10,
  };
}

describe("Direct PostgreSQL conversation lifecycle and concurrency SQL", () => {
  beforeAll(async () => {
    const url = sqlTestTarget(process.env);
    owner = new pg.Pool({
      connectionString: url.toString(),
      max: 1,
      connectionTimeoutMillis: 20000,
      statement_timeout: 30000,
      enableChannelBinding: true,
    });
    // Owner credentials are used ONLY for fixture setup/cleanup. SQL stores use
    // two separate app_user logins with no superuser or BYPASSRLS privileges.
    await owner.query(
      "insert into tenants (id, name, plan) values ($1, 'Neon integration A', 'pro'), ($2, 'Neon integration B', 'pro')",
      [tenant, otherTenant],
    );
    await owner.query(
      "insert into users (id, tenant_id, external_user_id, email, role) values ($1::uuid,$2::uuid,$1::text,'owner@neon-test.invalid','admin'), ($3::uuid,$2::uuid,$3::text,'peer@neon-test.invalid','member'), ($4::uuid,$5::uuid,$4::text,'outsider@neon-test.invalid','admin')",
      [user, tenant, peer, outsider, otherTenant],
    );
    url.username = "app_user";
    url.password = process.env.APP_DB_PASSWORD!;
    const config = {
      connectionString: url.toString(),
      max: 1,
      connectionTimeoutMillis: 20000,
      statement_timeout: 30000,
      enableChannelBinding: true,
    };
    db1 = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: new pg.Pool(config) }),
    });
    db2 = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: new pg.Pool(config) }),
    });
    first = createNeonConversationStoreFactory(db1).forTenant(scope);
    second = createNeonConversationStoreFactory(db2).forTenant(scope);
  });
  beforeEach(async () => {
    for (const table of ["agent_runs", "conversations", "guardrail_events"]) {
      // Names are a fixed test-owned allowlist, never user input.
      await owner.query(
        `delete from ${table} where tenant_id = any($1::uuid[])`,
        [[tenant, otherTenant]],
      );
    }
    conversation = randomUUID();
    await first.create({
      id: conversation,
      title: "Integration",
      requestSha256: "b".repeat(64),
    });
  });
  afterAll(async () => {
    await Promise.all([db1?.destroy(), db2?.destroy()]);
    if (owner) {
      try {
        await owner.query("delete from tenants where id = any($1::uuid[])", [
          [tenant, otherTenant],
        ]);
      } finally {
        await owner.end();
      }
    }
  });
  it("uses distinct backend sessions as non-bypass app_user and clears tenant context", async () => {
    const probe = sql<{
      pid: number;
      current_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>`select pg_backend_pid() as pid, current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
    const [a, b] = await Promise.all([probe.execute(db1), probe.execute(db2)]);
    expect(a.rows[0]).toMatchObject({
      current_user: "app_user",
      rolsuper: false,
      rolbypassrls: false,
    });
    expect(b.rows[0]).toMatchObject({
      current_user: "app_user",
      rolsuper: false,
      rolbypassrls: false,
    });
    expect(a.rows[0]!.pid).not.toBe(b.rows[0]!.pid);
    expect(
      (await sql`select id from conversations`.execute(db2)).rows,
    ).toHaveLength(0);
    expect(await first.get(conversation)).not.toBeNull();
    // PostgreSQL resets a previously LOCAL custom setting to '' rather than
    // NULL; the table policy can therefore reject with invalid UUID. Either
    // rejection or zero rows is fail-closed, never tenant data.
    try {
      expect(
        (await sql`select id from conversations`.execute(db1)).rows,
      ).toHaveLength(0);
    } catch (error) {
      expect((error as { code?: string }).code).toBe("22P02");
    }
  });
  it("serializes simultaneous retries into one run and one user message", async () => {
    const input = admission();
    const results = await Promise.all([
      first.begin(input),
      second.begin(input),
    ]);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results.map((r) => r.run.id)).toEqual([input.id, input.id]);
    expect(
      (
        await owner.query("select id from messages where run_id = $1", [
          input.id,
        ])
      ).rows,
    ).toHaveLength(1);
    await expect(
      second.begin({ ...input, requestSha256: "c".repeat(64) }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("enforces the per-user cap across simultaneous different-conversation requests", async () => {
    const other = randomUUID();
    await first.create({
      id: other,
      title: null,
      requestSha256: "b".repeat(64),
    });
    const results = await Promise.allSettled([
      first.begin(admission()),
      second.begin(admission(other)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "rate_limited" },
    });
    expect(
      (
        await owner.query("select id from agent_runs where tenant_id = $1", [
          tenant,
        ])
      ).rows,
    ).toHaveLength(1);
  });
  it("enforces user ownership and tenant isolation even for admins", async () => {
    const input = admission();
    await first.begin(input);
    for (const deniedScope of [
      { ...scope, userId: peer },
      { ...scope, tenantId: otherTenant, userId: outsider },
    ]) {
      const denied =
        createNeonConversationStoreFactory(db2).forTenant(deniedScope);
      expect(await denied.get(conversation)).toBeNull();
      expect(await denied.getRun(input.id)).toBeNull();
      await expect(denied.begin(admission())).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(denied.complete(completion(input.id))).rejects.toMatchObject(
        { code: "conflict" },
      );
    }
  });
  it("rolls back failed completion and admits only one simultaneous terminal writer", async () => {
    const input = admission();
    await first.begin(input);
    await expect(
      first.complete(completion(input.id, input.userMessageId)),
    ).rejects.toBeDefined();
    expect((await first.getRun(input.id))?.status).toBe("running");
    const results = await Promise.allSettled([
      first.complete(completion(input.id)),
      second.complete(completion(input.id)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect(
      (
        await owner.query(
          "select id from messages where run_id = $1 and role = 'assistant'",
          [input.id],
        )
      ).rows,
    ).toHaveLength(1);
    expect(await first.getRun(input.id)).toMatchObject({
      status: "abstained",
      usage,
      reservedUsage,
    });
    await second.fail(input.id, "run_failed");
    expect((await first.getRun(input.id))?.status).toBe("abstained");
  });
  it("expires leases and fences stale completion across connections", async () => {
    const input = admission();
    await first.begin(input);
    await owner.query(
      "update agent_runs set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1",
      [input.id],
    );
    await expect(second.complete(completion(input.id))).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await first.getRun(input.id)).toMatchObject({
      status: "failed",
      errorCode: "run_expired",
      usage: { usageEstimated: true },
    });
    expect(await second.begin(input)).toMatchObject({
      created: false,
      run: { status: "failed" },
    });
  });
  it("bounds newest-first completed history and isolates owners and tenants", async () => {
    const completed: string[] = [];
    for (let i = 0; i < 3; i++) {
      const input = admission();
      await first.begin(input);
      await first.complete({
        ...completion(input.id),
        answer: {
          ...answer,
          abstained: false,
          answer: "Synthetic completed turn",
        },
      });
      await owner.query(
        "update agent_runs set created_at = clock_timestamp() - $2 * interval '1 minute' where id = $1",
        [input.id, 10 - i],
      );
      completed.push(input.id);
    }
    const abstained = admission();
    await first.begin(abstained);
    await first.complete(completion(abstained.id));
    const running = admission();
    await first.begin(running);
    const history = await second.history(conversation, 2);
    expect(history.map((turn) => turn.runId)).toEqual(
      completed.slice(1).reverse(),
    );
    expect(
      history.every(
        (turn) => turn.question === "Neon race test" && !turn.answer.abstained,
      ),
    ).toBe(true);
    for (const deniedScope of [
      { ...scope, userId: peer },
      { ...scope, tenantId: otherTenant, userId: outsider },
    ]) {
      const denied =
        createNeonConversationStoreFactory(db2).forTenant(deniedScope);
      await expect(denied.history(conversation, 2)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(denied.delete(conversation)).rejects.toMatchObject({
        code: "not_found",
      });
    }
    for (const limit of [0, -1, 201, 1.5, NaN])
      await expect(first.history(conversation, limit)).rejects.toMatchObject({
        code: "validation_failed",
      });
    expect(await first.get(conversation)).not.toBeNull();
  });

  it("deletes inactive owned content atomically, retaining billing and an append-only audit", async () => {
    const input = admission();
    await first.begin(input);
    await first.recordStep(input.id, {
      idx: 0,
      kind: "route",
      state: "route",
      latencyMs: 1,
      summary: { evidenceCount: 0, nextState: "retrieve" },
    });
    await first.complete(completion(input.id));
    const eventId = randomUUID();
    await owner.query(
      "insert into usage_events (tenant_id, run_id, kind, event_id) values ($1, $2, 'llm', $3)",
      [tenant, input.id, eventId],
    );
    await second.delete(conversation);
    expect(await first.get(conversation)).toBeNull();
    expect(await first.getRun(input.id)).toBeNull();
    for (const table of ["messages", "agent_steps"])
      expect(
        (
          await owner.query(`select id from ${table} where run_id = $1`, [
            input.id,
          ])
        ).rows,
      ).toHaveLength(0);
    expect(
      (
        await owner.query("select id from usage_events where event_id = $1", [
          eventId,
        ])
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await owner.query(
          "select actor, meta from audit_log where tenant_id = $1 and action = 'conversation.delete' and target_id = $2",
          [tenant, conversation],
        )
      ).rows,
    ).toEqual([{ actor: user, meta: {} }]);
    await expect(first.delete(conversation)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(
      (
        await owner.query(
          "select id from audit_log where tenant_id = $1 and action = 'conversation.delete' and target_id = $2",
          [tenant, conversation],
        )
      ).rows,
    ).toHaveLength(1);
  });

  it("rejects active deletion without partial changes or a success audit", async () => {
    const input = admission();
    await first.begin(input);
    await expect(second.delete(conversation)).rejects.toMatchObject({
      code: "conflict",
    });
    expect((await first.getRun(input.id))?.status).toBe("running");
    expect(
      (
        await owner.query("select id from messages where run_id = $1", [
          input.id,
        ])
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await owner.query(
          "select id from audit_log where tenant_id = $1 and target_id = $2",
          [tenant, conversation],
        )
      ).rows,
    ).toHaveLength(0);
    await first.fail(input.id, "cancelled");
    await second.delete(conversation);
    expect(await first.get(conversation)).toBeNull();
  });

  it("serializes admission versus deletion across separate connections", async () => {
    // Exercise both dispatch orders, never accept FK failures or orphan runs as
    // an admissible race outcome. Both methods must use the same advisory lock.
    for (let i = 0; i < 8; i++) {
      const id = randomUUID();
      await first.create({ id, title: null, requestSha256: "d".repeat(64) });
      const input = admission(id);
      const begin = () => first.begin(input);
      const remove = () => second.delete(id);
      const results =
        i % 2 === 0
          ? await Promise.allSettled([begin(), remove()])
          : (await Promise.allSettled([remove(), begin()])).reverse();
      const [admitted, deleted] = results;
      if (admitted!.status === "fulfilled") {
        expect(deleted).toMatchObject({
          status: "rejected",
          reason: { code: "conflict" },
        });
        expect((await second.getRun(input.id))?.status).toBe("running");
        await first.fail(input.id, "cancelled");
        await second.delete(id);
      } else {
        expect(admitted).toMatchObject({
          status: "rejected",
          reason: { code: "not_found" },
        });
        expect(deleted!.status).toBe("fulfilled");
      }
      expect(await first.get(id)).toBeNull();
      expect(
        (
          await owner.query("select id from agent_runs where id = $1", [
            input.id,
          ])
        ).rows,
      ).toHaveLength(0);
      expect(
        (
          await owner.query(
            "select id from messages where conversation_id = $1",
            [id],
          )
        ).rows,
      ).toHaveLength(0);
    }
  });

  it("sweeps only old tenant-local terminal content, expires leases, and preserves ledgers and active work", async () => {
    const old = admission();
    await first.begin(old);
    await first.recordStep(old.id, {
      idx: 0,
      kind: "route",
      state: "route",
      latencyMs: 1,
      summary: { evidenceCount: 0, nextState: "retrieve" },
    });
    await first.complete(completion(old.id));
    await owner.query(
      "update agent_runs set created_at = clock_timestamp() - interval '40 days' where id = $1",
      [old.id],
    );
    await owner.query(
      "update conversations set created_at = clock_timestamp() - interval '40 days' where id = $1",
      [conversation],
    );
    const liveConversation = randomUUID();
    await first.create({
      id: liveConversation,
      title: null,
      requestSha256: "e".repeat(64),
    });
    const active = admission(liveConversation);
    await first.begin(active);
    await owner.query(
      "update agent_runs set created_at = clock_timestamp() - interval '40 days', lease_expires_at = clock_timestamp() + interval '1 hour' where id = $1",
      [active.id],
    );
    const expiringConversation = randomUUID();
    await first.create({
      id: expiringConversation,
      title: null,
      requestSha256: "f".repeat(64),
    });
    const expired = admission(expiringConversation);
    await first.begin({ ...expired, maxConcurrentRuns: 2 });
    await owner.query(
      "update agent_runs set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1",
      [expired.id],
    );
    const otherConversation = randomUUID(),
      otherRun = randomUUID();
    await owner.query(
      "insert into conversations (id, tenant_id, user_id, created_at) values ($1, $2, $3, clock_timestamp() - interval '40 days')",
      [otherConversation, otherTenant, outsider],
    );
    await owner.query(
      "insert into agent_runs (id, tenant_id, user_id, conversation_id, status, created_at) values ($1,$2,$3,$4,'failed',clock_timestamp() - interval '40 days')",
      [otherRun, otherTenant, outsider, otherConversation],
    );
    const oldGuard = randomUUID(),
      newGuard = randomUUID(),
      otherGuard = randomUUID(),
      orphan = randomUUID(),
      ledger = randomUUID(),
      audit = randomUUID();
    await owner.query(
      "insert into messages (id, conversation_id, tenant_id, role, content, created_at) values ($1,$2,$3,'user','synthetic orphan',clock_timestamp() - interval '40 days')",
      [orphan, liveConversation, tenant],
    );
    await owner.query(
      "insert into guardrail_events (id, tenant_id, stage, guard_id, verdict, at) values ($1,$2,'input','test','allow',clock_timestamp() - interval '40 days'), ($3,$2,'input','test','allow',clock_timestamp()), ($4,$5,'input','test','allow',clock_timestamp() - interval '40 days')",
      [oldGuard, tenant, newGuard, otherGuard, otherTenant],
    );
    await owner.query(
      "insert into usage_events (id, tenant_id, run_id, kind, event_id, ts) values ($1::uuid,$2,$3,'llm',$1::text,clock_timestamp() - interval '40 days')",
      [ledger, tenant, old.id],
    );
    await owner.query(
      "insert into audit_log (id, tenant_id, action, at) values ($1,$2,'synthetic.test',clock_timestamp() - interval '40 days')",
      [audit, tenant],
    );
    const maintenance = createNeonMaintenanceFactory(db2).forTenant(scope);
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
    expect(await maintenance.sweep({ before: cutoff, batchSize: 10 })).toEqual({
      expired: 1,
      runs: 1,
      messages: 3,
      guards: 1,
      conversations: 1,
    });
    expect((await first.getRun(active.id))?.status).toBe("running");
    expect(await first.getRun(expired.id)).toMatchObject({
      status: "failed",
      errorCode: "run_expired",
      usage: { usageEstimated: true },
    });
    expect(await first.get(conversation)).toBeNull();
    for (const [table, id] of [
      ["usage_events", ledger],
      ["audit_log", audit],
      ["guardrail_events", newGuard],
      ["guardrail_events", otherGuard],
      ["agent_runs", otherRun],
      ["conversations", otherConversation],
    ])
      expect(
        (await owner.query(`select id from ${table} where id = $1`, [id])).rows,
      ).toHaveLength(1);
    expect(
      (
        await owner.query("select id from agent_steps where run_id = $1", [
          old.id,
        ])
      ).rows,
    ).toHaveLength(0);
    expect(
      (await owner.query("select id from messages where id = $1", [orphan]))
        .rows,
    ).toHaveLength(0);
    expect(await maintenance.sweep({ before: cutoff, batchSize: 10 })).toEqual({
      expired: 0,
      runs: 0,
      messages: 0,
      guards: 0,
      conversations: 0,
    });
  });

  it("bounds concurrent maintenance batches without double-pruning or cross-tenant deletion", async () => {
    const ids = Array.from({ length: 5 }, () => randomUUID());
    for (const id of ids)
      await owner.query(
        "insert into agent_runs (id, tenant_id, user_id, status, created_at) values ($1,$2,$3,'failed',clock_timestamp() - interval '40 days')",
        [id, tenant, user],
      );
    const input = {
      before: new Date(Date.now() - 30 * 86400000).toISOString(),
      batchSize: 2,
    };
    const a = createNeonMaintenanceFactory(db1).forTenant(scope);
    const b = createNeonMaintenanceFactory(db2).forTenant(scope);
    const results = await Promise.all([a.sweep(input), b.sweep(input)]);
    expect(results.every((result) => result.runs <= 2)).toBe(true);
    expect(results.reduce((sum, result) => sum + result.runs, 0)).toBe(4);
    expect(
      (
        await owner.query(
          "select id from agent_runs where id = any($1::uuid[])",
          [ids],
        )
      ).rows,
    ).toHaveLength(1);
    expect((await a.sweep(input)).runs).toBe(1);
    expect((await b.sweep(input)).runs).toBe(0);
    for (const batchSize of [0, 1001, 1.5, NaN])
      await expect(a.sweep({ ...input, batchSize })).rejects.toThrow(
        "invalid_maintenance_budget",
      );
    await expect(a.sweep({ ...input, before: "invalid" })).rejects.toThrow(
      "invalid_maintenance_budget",
    );
  });
  it("retains degraded failure metadata and accounting across independent sessions", async () => {
    const input = admission();
    await first.begin(input);
    await first.fail(input.id, "run_failed", {
      usage,
      reservedUsage,
      degraded: ["graph", "retrieval_only"],
    });
    expect(await second.getRun(input.id)).toMatchObject({
      status: "failed",
      result: null,
      usage,
      degraded: ["graph", "retrieval_only"],
    });
    await second.fail(input.id, "cancelled", {
      usage,
      reservedUsage,
      degraded: [],
    });
    expect(await first.getRun(input.id)).toMatchObject({
      errorCode: "run_failed",
      degraded: ["graph", "retrieval_only"],
    });
  });
});
