import { randomUUID } from "node:crypto";
import pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createNeonConversationStoreFactory } from "../src/adapters/neon/stores/conversations.js";
import type { Database } from "../src/adapters/neon/schema.js";
import type { ConversationStore, TenantScope } from "../src/ports/index.js";

// No URL literals or logged driver errors. This suite is explicitly opted into
// by scripts/neon-test.sh; it does NOT run in the ordinary offline unit suite.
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

describe("Neon direct-connection conversation SQL", () => {
  beforeAll(async () => {
    if (
      process.env.NEON_TEST_CONFIRM !== "TESTING_ONLY" ||
      !process.env.DATABASE_URL ||
      !process.env.APP_DB_PASSWORD
    )
      throw new Error("explicit_neon_test_configuration_required");
    const url = new URL(process.env.DATABASE_URL);
    if (
      !url.hostname.endsWith(".neon.tech") ||
      url.hostname.includes("-pooler.") ||
      !["require", "verify-full"].includes(
        url.searchParams.get("sslmode") ?? "",
      )
    )
      throw new Error("direct_tls_neon_endpoint_required");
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
    url.password = process.env.APP_DB_PASSWORD;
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
    await owner.query("delete from agent_runs where tenant_id = $1", [tenant]);
    await owner.query("delete from conversations where tenant_id = $1", [
      tenant,
    ]);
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
});
