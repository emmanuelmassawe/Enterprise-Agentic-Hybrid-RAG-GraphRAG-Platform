import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createNeonMaintenanceFactory } from "./maintenance.js";
import { withTenant } from "../tenant.js";
import { createNeonToolAuditFactory } from "./tool-audit.js";
import { createNeonConversationStoreFactory } from "./conversations.js";
import type { Database } from "../schema.js";
import type { ConversationStore, TenantScope } from "../../../ports/index.js";

const ROOT = new URL("../../../../../../", import.meta.url);
const A = "11111111-1111-4111-8111-111111111111",
  B = "22222222-2222-4222-8222-222222222222";
const USER = "aaaaaaaa-0000-4000-8000-000000000001";
const CONV = "55555555-5555-4555-8555-555555555555",
  RUN = "66666666-6666-4666-8666-666666666666";
const MSG = "77777777-7777-4777-8777-777777777777",
  ASSISTANT = "88888888-8888-4888-8888-888888888888";
const scope: TenantScope = {
  tenantId: A,
  userId: USER,
  role: "admin",
  roles: ["admin"],
  plan: "pro",
  requestId: "store-test",
};
const admission = {
  id: RUN,
  conversationId: CONV,
  userMessageId: MSG,
  content: "question",
  requestSha256: "b".repeat(64),
  leaseMs: 75000,
  maxConcurrentRuns: 1,
  maxDepth: 200,
  promptVersion: "test-v1",
};
const answer = {
  answer: "Insufficient evidence.",
  citations: [],
  route: "lookup" as const,
  confidence: 0,
  abstained: true,
  degraded: [],
};
const completion = {
  runId: RUN,
  assistantMessageId: ASSISTANT,
  answer,
  evidenceState: [],
  usage: {
    llmCalls: 2,
    tokensIn: 110,
    tokensOut: 9,
    costMicroUsd: 40,
    usageEstimated: false,
  },
  reservedUsage: {
    steps: 3,
    retrievalRounds: 1,
    llmCalls: 2,
    inputTokens: 1500,
    toolCalls: 0,
    costMicroUsd: 2000,
  },
  latencyMs: 60,
};
let engine: PGlite;
let db: Kysely<Database>;
let store: ConversationStore;

/** Actual PostgreSQL (WASM) parser, transactions, constraints and RLS, with all
 * migrations applied twice. NOT a Neon transport or multi-connection lock test.
 */
describe("Neon conversation SQL on embedded PostgreSQL", () => {
  beforeAll(async () => {
    engine = new PGlite({ extensions: { vector, pg_trgm, pgcrypto } });
    const migrationDir = new URL("db/migrations/", ROOT);
    for (let round = 0; round < 2; round++)
      for (const file of readdirSync(migrationDir)
        .filter((f) => f.endsWith(".sql"))
        .sort())
        await engine.exec(readFileSync(new URL(file, migrationDir), "utf8"));
    for (const file of ["schema_contract.sql", "seed_two_tenants.sql"])
      await engine.exec(
        readFileSync(new URL(`db/tests/${file}`, ROOT), "utf8").replace(
          /^\\.*$/gm,
          "",
        ),
      );
    await engine.exec("SET ROLE app_user");
    db = new Kysely<Database>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...createPgConfig(engine), max: 1 }),
      }),
    });
    store = createNeonConversationStoreFactory(db).forTenant(scope);
  }, 120000);
  beforeEach(async () => {
    await db.transaction().execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${A}, true)`.execute(tx);
      await sql`delete from agent_runs where tenant_id = ${A}`.execute(tx);
      await sql`delete from conversations where tenant_id = ${A}`.execute(tx);
    });
  });
  afterAll(async () => {
    await db?.destroy();
    await engine?.close();
  });

  it("accepts the ordinary app_user in the staging role safety gate", async () => {
    const check = readFileSync(
      new URL("db/tests/staging_app_role.sql", ROOT),
      "utf8",
    );
    await expect(engine.exec(check)).resolves.toBeDefined();
  });
  it.each([
    ["BYPASSRLS", "ALTER ROLE app_user BYPASSRLS"],
    ["CREATEROLE", "ALTER ROLE app_user CREATEROLE"],
    [
      "privileged membership",
      "CREATE ROLE unsafe_staging_parent NOLOGIN; GRANT unsafe_staging_parent TO app_user",
    ],
    ["table ownership", "ALTER TABLE conversations OWNER TO app_user"],
  ])(
    "rejects %s even before staging migration/deployment",
    async (_label, mutation) => {
      const check = readFileSync(
        new URL("db/tests/staging_app_role.sql", ROOT),
        "utf8",
      );
      await engine.exec("RESET ROLE; BEGIN;");
      try {
        await engine.exec(mutation!);
        await expect(engine.exec(check)).rejects.toThrow(
          "unsafe_application_role",
        );
      } finally {
        await engine.exec("ROLLBACK; SET ROLE app_user;");
      }
      await expect(engine.exec(check)).resolves.toBeDefined();
    },
  );
  it("runs as NOBYPASSRLS and fails closed without local tenant context", async () => {
    const role = await sql<{
      current_user: string;
    }>`select current_user`.execute(db);
    expect(role.rows[0]?.current_user).toBe("app_user");
    expect(
      (await sql`select id from conversations`.execute(db)).rows,
    ).toHaveLength(0);
  });
  it("creates idempotently, rejects changed payload, and resolves external identity", async () => {
    const input = { id: CONV, title: "Test", requestSha256: "a".repeat(64) };
    expect((await store.create(input)).id).toBe(CONV);
    expect((await store.create(input)).id).toBe(CONV);
    await expect(
      store.create({ ...input, requestSha256: "c".repeat(64) }),
    ).rejects.toMatchObject({ code: "conflict" });
    const external = createNeonConversationStoreFactory(db).forTenant({
      ...scope,
      userId: "user_a1",
    });
    expect((await external.get(CONV))?.id).toBe(CONV);
    const missing = createNeonConversationStoreFactory(db).forTenant({
      ...scope,
      userId: "not-provisioned",
    });
    await expect(missing.create({ ...input, id: RUN })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
  it("enforces ownership within a tenant, cross-tenant isolation and admin non-bypass", async () => {
    await store.create({
      id: CONV,
      title: "Private",
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    for (const other of [
      { ...scope, userId: "aaaaaaaa-0000-4000-8000-000000000002" },
      { ...scope, tenantId: B, userId: "bbbbbbbb-0000-4000-8000-000000000001" },
    ]) {
      const denied = createNeonConversationStoreFactory(db).forTenant(other);
      expect(await denied.get(CONV)).toBeNull();
      expect(await denied.getRun(RUN)).toBeNull();
      await expect(
        denied.begin({ ...admission, id: ASSISTANT }),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(denied.complete(completion)).rejects.toMatchObject({
        code: "conflict",
      });
    }
  });
  it("atomically admits one run/user message and returns the same run on retry", async () => {
    await store.create({
      id: CONV,
      title: null,
      requestSha256: "a".repeat(64),
    });
    expect((await store.begin(admission)).created).toBe(true);
    expect((await store.begin(admission)).created).toBe(false);
    await expect(
      store.begin({ ...admission, requestSha256: "c".repeat(64) }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      store.begin({ ...admission, id: ASSISTANT }),
    ).rejects.toMatchObject({ code: "conflict" });
    await db.transaction().execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${A}, true)`.execute(tx);
      expect(
        (await sql`select id from messages where run_id = ${RUN}`.execute(tx))
          .rows,
      ).toHaveLength(1);
    });
  });
  it("enforces cross-conversation concurrency and depth before inserting", async () => {
    await store.create({
      id: CONV,
      title: null,
      requestSha256: "a".repeat(64),
    });
    await store.create({
      id: ASSISTANT,
      title: null,
      requestSha256: "a".repeat(64),
    });
    await expect(
      store.begin({ ...admission, maxDepth: 1 }),
    ).rejects.toMatchObject({ code: "budget_exceeded" });
    expect(await store.getRun(RUN)).toBeNull();
    await store.begin(admission);
    await expect(
      store.begin({ ...admission, id: MSG, conversationId: ASSISTANT }),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });
  it("persists metadata-only traces and terminal measured/reserved usage atomically", async () => {
    await store.create({
      id: CONV,
      title: null,
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    await store.recordStep(RUN, {
      idx: 0,
      kind: "route",
      state: "route",
      latencyMs: 4,
      summary: { evidenceCount: 0, nextState: "retrieve" },
    });
    await store.complete(completion);
    const run = await store.getRun(RUN);
    expect(run).toMatchObject({
      status: "abstained",
      result: answer,
      usage: completion.usage,
      reservedUsage: completion.reservedUsage,
      leaseExpiresAt: null,
    });
    expect(run?.traces[0]?.summary).toEqual({
      evidenceCount: 0,
      nextState: "retrieve",
    });
    await store.fail(RUN, "run_failed");
    expect((await store.getRun(RUN))?.status).toBe("abstained");
    await expect(store.complete(completion)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      store.recordStep(RUN, {
        idx: 1,
        kind: "grade",
        state: "grade",
        latencyMs: 2,
        summary: { evidenceCount: 0, nextState: "abstain" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("retains known accounting on failure and cannot later overwrite it", async () => {
    await store.create({
      id: CONV,
      title: null,
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    await store.fail(RUN, "run_failed", {
      usage: completion.usage,
      reservedUsage: completion.reservedUsage,
    });
    expect(await store.getRun(RUN)).toMatchObject({
      status: "failed",
      errorCode: "run_failed",
      usage: completion.usage,
      reservedUsage: completion.reservedUsage,
      result: null,
    });
    await store.fail(RUN, "cancelled");
    expect(await store.getRun(RUN)).toMatchObject({
      errorCode: "run_failed",
      usage: completion.usage,
    });
    await expect(store.complete(completion)).rejects.toMatchObject({
      code: "conflict",
    });
  });
  it("persists strict metadata-only tool audit with tenant RLS and append-only grants", async () => {
    const audit = createNeonToolAuditFactory(db).forTenant(scope);
    const event = {
      callIndex: 0,
      tool: "get_chunks" as const,
      phase: "started" as const,
      tier: "T0" as const,
      reason: "ok" as const,
      resultCount: 0,
    };
    await audit.record(RUN, event);
    await expect(
      audit.record(RUN, {
        ...event,
        arguments: "private payload",
      } as typeof event),
    ).rejects.toBeDefined();
    await db.transaction().execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${A}, true)`.execute(tx);
      const rows = await sql<{
        meta: unknown;
        actor: string;
      }>`select meta, actor from audit_log where target_id = ${RUN}`.execute(
        tx,
      );
      expect(rows.rows).toEqual([{ meta: event, actor: scope.userId }]);
    });
    await db.transaction().execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${B}, true)`.execute(tx);
      expect(
        (
          await sql`select meta from audit_log where target_id = ${RUN}`.execute(
            tx,
          )
        ).rows,
      ).toEqual([]);
    });
    await expect(
      db.transaction().execute(async (tx) => {
        await sql`select set_config('app.tenant_id', ${A}, true)`.execute(tx);
        await sql`delete from audit_log where target_id = ${RUN}`.execute(tx);
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });
  it("rolls back the terminal update if assistant-message insertion fails", async () => {
    await store.create({
      id: CONV,
      title: null,
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    await expect(
      store.complete({ ...completion, assistantMessageId: MSG }),
    ).rejects.toBeDefined();
    expect((await store.getRun(RUN))?.status).toBe("running");
    await store.complete(completion);
    expect((await store.getRun(RUN))?.status).toBe("abstained");
  });
  it("expires abandoned runs and fences late writes without restarting a key", async () => {
    await store.create({
      id: CONV,
      title: null,
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    await db.transaction().execute(async (tx) => {
      await sql`select set_config('app.tenant_id', ${A}, true)`.execute(tx);
      await sql`update agent_runs set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${RUN}`.execute(
        tx,
      );
    });
    expect(await store.getRun(RUN)).toMatchObject({
      status: "failed",
      errorCode: "run_expired",
    });
    await expect(store.complete(completion)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await store.begin(admission)).toMatchObject({
      created: false,
      run: { status: "failed" },
    });
    expect(
      (
        await store.begin({
          ...admission,
          id: ASSISTANT,
          userMessageId: ASSISTANT,
        })
      ).created,
    ).toBe(true);
  });
  it("reads bounded completed owned history and never another actor/tenant's turns", async () => {
    await store.create({
      id: CONV,
      title: "History",
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    expect(await store.history(CONV, 24)).toEqual([]);
    await store.complete({
      ...completion,
      answer: {
        ...answer,
        answer: "A grounded answer",
        abstained: false,
        confidence: 0.9,
      },
    });
    const turns = await store.history(CONV, 24);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.question).toBe("question");
    const other = createNeonConversationStoreFactory(db).forTenant({
      ...scope,
      userId: "aaaaaaaa-0000-4000-8000-000000000002",
    });
    await expect(other.history(CONV, 24)).rejects.toMatchObject({
      code: "not_found",
    });
    const cross = createNeonConversationStoreFactory(db).forTenant({
      ...scope,
      tenantId: B,
    });
    await expect(cross.history(CONV, 24)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(store.history(CONV, 201)).rejects.toMatchObject({
      code: "validation_failed",
    });
  });
  it("fences conversation deletion against active runs and cascades only owned content", async () => {
    await store.create({
      id: CONV,
      title: "Delete",
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    await expect(store.delete(CONV)).rejects.toMatchObject({
      code: "conflict",
    });
    const other = createNeonConversationStoreFactory(db).forTenant({
      ...scope,
      userId: "aaaaaaaa-0000-4000-8000-000000000002",
    });
    await expect(other.delete(CONV)).rejects.toMatchObject({
      code: "not_found",
    });
    await store.complete(completion);
    await store.delete(CONV);
    expect(await store.get(CONV)).toBe(null);
    expect(await store.getRun(RUN)).toBe(null);
    const messages = await withTenant(db, A, (tx) =>
      sql`select id from messages where conversation_id = ${CONV}::uuid`.execute(
        tx,
      ),
    );
    expect(messages.rows).toHaveLength(0);
  });
  it("sweeps expired leases and old metadata without touching append-only billing or another tenant", async () => {
    await store.create({
      id: CONV,
      title: "Old",
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    await withTenant(db, A, async (tx) => {
      await sql`update agent_runs set lease_expires_at = clock_timestamp() - interval '1 second', created_at = clock_timestamp() - interval '31 days' where id = ${RUN}::uuid`.execute(
        tx,
      );
      await sql`update conversations set created_at = clock_timestamp() - interval '31 days' where id = ${CONV}::uuid`.execute(
        tx,
      );
      await sql`insert into guardrail_events (tenant_id, run_id, stage, guard_id, verdict, at) values (${A}, ${RUN}::uuid, 'input', 'test', 'allow', clock_timestamp() - interval '31 days')`.execute(
        tx,
      );
    });
    const tenantB = await withTenant(db, B, (tx) =>
      sql`select id from usage_events`.execute(tx),
    );
    const billing = await withTenant(db, A, (tx) =>
      sql`select id from usage_events`.execute(tx),
    );
    const sweep = createNeonMaintenanceFactory(db).forTenant(scope);
    const result = await sweep.sweep({
      before: new Date(Date.now() - 30 * 86400000).toISOString(),
      batchSize: 10,
    });
    expect(result).toEqual({
      expired: 1,
      runs: 1,
      messages: 1,
      guards: 1,
      conversations: 1,
    });
    expect(await store.getRun(RUN)).toBe(null);
    expect(
      (
        await withTenant(db, A, (tx) =>
          sql`select id from usage_events`.execute(tx),
        )
      ).rows,
    ).toEqual(billing.rows);
    expect(
      (
        await withTenant(db, B, (tx) =>
          sql`select id from usage_events`.execute(tx),
        )
      ).rows,
    ).toEqual(tenantB.rows);
    expect(
      await sweep.sweep({
        before: new Date(Date.now() - 30 * 86400000).toISOString(),
        batchSize: 10,
      }),
    ).toEqual({
      expired: 0,
      runs: 0,
      messages: 0,
      guards: 0,
      conversations: 0,
    });
  });
  it("retains live leases and rejects invalid maintenance fanout", async () => {
    await store.create({
      id: CONV,
      title: "Live",
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    await withTenant(db, A, (tx) =>
      sql`update agent_runs set created_at = clock_timestamp() - interval '31 days' where id = ${RUN}::uuid`.execute(
        tx,
      ),
    );
    const sweep = createNeonMaintenanceFactory(db).forTenant(scope);
    expect(
      (await sweep.sweep({ before: new Date().toISOString(), batchSize: 1 }))
        .runs,
    ).toBe(0);
    expect((await store.getRun(RUN))?.status).toBe("running");
    await expect(
      sweep.sweep({ before: new Date().toISOString(), batchSize: 1001 }),
    ).rejects.toThrow("invalid_maintenance_budget");
  });
  it("persists failure degradation with accounting and fences later failed writers", async () => {
    await store.create({
      id: CONV,
      title: null,
      requestSha256: "a".repeat(64),
    });
    await store.begin(admission);
    await store.fail(RUN, "run_failed", {
      usage: completion.usage,
      reservedUsage: completion.reservedUsage,
      degraded: ["graph", "retrieval_only"],
    });
    expect(await store.getRun(RUN)).toMatchObject({
      status: "failed",
      degraded: ["graph", "retrieval_only"],
      result: null,
      usage: completion.usage,
    });
    await store.fail(RUN, "cancelled", {
      usage: completion.usage,
      reservedUsage: completion.reservedUsage,
      degraded: [],
    });
    expect(await store.getRun(RUN)).toMatchObject({
      errorCode: "run_failed",
      degraded: ["graph", "retrieval_only"],
    });
  });
});
