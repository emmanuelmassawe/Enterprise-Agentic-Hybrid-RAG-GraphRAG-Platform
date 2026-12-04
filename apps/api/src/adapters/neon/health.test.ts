import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NeonHealthStore } from "./health.js";
import type { Database } from "./schema.js";

const ROOT = new URL("../../../../../", import.meta.url);
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
let engine: PGlite;
let db: Kysely<Database>;
let health: NeonHealthStore;
const queries: string[] = [];

// Actual migrated PostgreSQL/RLS via WASM + pg adapter. Not live Neon WS/TLS.
describe("Neon warmup tenant context on PostgreSQL", () => {
  beforeAll(async () => {
    engine = new PGlite({ extensions: { vector, pg_trgm, pgcrypto } });
    for (const file of readdirSync(new URL("db/migrations/", ROOT)).filter((f) => f.endsWith(".sql")).sort()) {
      await engine.exec(readFileSync(new URL(`db/migrations/${file}`, ROOT), "utf8"));
    }
    await engine.exec(readFileSync(new URL("db/tests/seed_two_tenants.sql", ROOT), "utf8").replace(/^\\.*$/gm, ""));
    db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: new pg.Pool({ ...createPgConfig(engine), max: 1 }) }),
      log(event) { if (event.level === "query") queries.push(event.query.sql); },
    });
    await sql`set role app_user`.execute(db);
    health = new NeonHealthStore(db);
  }, 120000);
  beforeEach(async () => {
    // PostgreSQL keeps custom GUC as empty after SET LOCAL transaction cleanup.
    // Force this realistic pooled-connection state for deterministic regression.
    await sql`select set_config('app.tenant_id', '', false)`.execute(db);
    expect((await sql<{ who: string }>`select current_user as who`.execute(db)).rows[0]?.who).toBe("app_user");
    queries.length = 0;
  });
  afterAll(async () => { await db?.destroy(); await engine?.close(); });

  it("warms both tenants with transaction-local RLS and no session leak", async () => {
    for (const id of [A, B]) {
      const result = await health.warm(id);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect((await sql<{ tenant: string | null }>`select nullif(current_setting('app.tenant_id', true), '') as tenant`.execute(db)).rows[0]?.tenant).toBeNull();
    }
    expect(queries.filter((q) => q.toLowerCase().includes("set transaction read only"))).toHaveLength(2);
    expect(queries.filter((q) => q.includes("set_config('app.tenant_id'"))).toHaveLength(2);
    expect(queries.some((q) => q.toLowerCase().includes("count(*)"))).toBe(false);
    expect(queries.some((q) => q.toLowerCase().includes("exists"))).toBe(true);
  });

  it("rejects malformed tenant before database access", async () => {
    await expect(health.warm("user_not_a_uuid")).rejects.toThrow("invalid tenant id");
    expect(queries).toHaveLength(0);
  });

  it("public connectivity ping works without a tenant context", async () => {
    await expect(health.ping()).resolves.toBe(true);
    expect(queries).toHaveLength(1);
  });

  it("does not bypass missing privileges and rolls back tenant context on failure", async () => {
    await sql`reset role`.execute(db);
    await sql`revoke select on chunks from app_user`.execute(db);
    await sql`set role app_user`.execute(db);
    expect((await sql<{ who: string }>`select current_user as who`.execute(db)).rows[0]?.who).toBe("app_user");
    try {
      await expect(health.warm(A)).rejects.toThrow();
    } finally {
      await sql`reset role`.execute(db);
      await sql`grant select on chunks to app_user`.execute(db);
      await sql`set role app_user`.execute(db);
    }
    expect((await sql<{ tenant: string | null }>`select nullif(current_setting('app.tenant_id', true), '') as tenant`.execute(db)).rows[0]?.tenant).toBeNull();
    await expect(health.warm(B)).resolves.toHaveProperty("latencyMs");
  });
});
