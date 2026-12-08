import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createNeonConsoleFactory } from "./console.js";
import { withTenant } from "../tenant.js";
import type { Database } from "../schema.js";
import type { TenantScope } from "../../../ports/index.js";
const ROOT = new URL("../../../../../../", import.meta.url);
const A = "11111111-1111-4111-8111-111111111111",
  B = "22222222-2222-4222-8222-222222222222";
let engine: PGlite;
let db: Kysely<Database>;
function scope(tenantId = A, userId = "user_a1"): TenantScope {
  return {
    tenantId,
    userId,
    role: "owner",
    roles: ["owner"],
    plan: "free",
    requestId: "console-test",
  };
}
describe("console metadata on migrated PostgreSQL with ordinary app_user", () => {
  beforeAll(async () => {
    engine = new PGlite({ extensions: { vector, pg_trgm, pgcrypto } });
    for (const file of readdirSync(new URL("db/migrations/", ROOT))
      .filter((f) => f.endsWith(".sql"))
      .sort())
      await engine.exec(
        readFileSync(new URL(`db/migrations/${file}`, ROOT), "utf8"),
      );
    await engine.exec(
      readFileSync(
        new URL("db/tests/seed_two_tenants.sql", ROOT),
        "utf8",
      ).replace(/^\\.*$/gm, ""),
    );
    db = new Kysely<Database>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...createPgConfig(engine), max: 1 }),
      }),
    });
    await sql`set role app_user`.execute(db);
    for (const tenant of [A, B])
      await withTenant(db, tenant, async (tx) => {
        for (let i = 0; i < 3; i++) {
          await sql`insert into approvals (tenant_id, kind, tier, payload, payload_sha256) values (${tenant}, ${tenant === A ? "synthetic_action" : "FOREIGN"}, 'T3', '{"secret":"PRIVATE-PAYLOAD"}', 'PRIVATE-HASH')`.execute(
            tx,
          );
          await sql`insert into review_queue (tenant_id, reason, correction) values (${tenant}, 'sampled', 'PRIVATE-CORRECTION')`.execute(
            tx,
          );
          await sql`insert into audit_log (tenant_id, action, meta) values (${tenant}, 'action.recorded', '{"secret":"PRIVATE-META"}')`.execute(
            tx,
          );
        }
      });
  }, 120000);
  afterAll(async () => {
    await db?.destroy();
    await engine?.close();
  });
  it.each(["approvals", "review-queue", "audit"] as const)(
    "returns bounded tenant-only projection for %s",
    async (view) => {
      const store = createNeonConsoleFactory(db).forTenant(scope());
      const page1 = await store.list(view, { limit: 2 });
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();
      const pages = [page1];
      while (pages.at(-1)?.nextCursor && pages.length < 20) {
        pages.push(
          await store.list(view, {
            limit: 2,
            cursor: pages.at(-1)!.nextCursor!,
          }),
        );
      }
      expect(pages.at(-1)?.nextCursor).toBeNull();
      const all = pages.flatMap((p) => p.items);
      const table =
        view === "approvals"
          ? "approvals"
          : view === "review-queue"
            ? "review_queue"
            : "audit_log";
      const count = await withTenant(db, A, (tx) =>
        sql<{
          n: string;
        }>`select count(*) as n from ${sql.table(table)} where tenant_id = ${A}`.execute(
          tx,
        ),
      );
      expect(all.length).toBe(Number(count.rows[0]?.n));
      expect(new Set(all.map((r) => r.id)).size).toBe(all.length);
      expect(JSON.stringify(pages)).not.toMatch(
        /PRIVATE|FOREIGN|tenant_id|payload|correction|meta/,
      );
      expect(
        (await sql<{ role: string }>`select current_user as role`.execute(db))
          .rows[0]?.role,
      ).toBe("app_user");
      expect(
        (
          await sql<{
            id: string | null;
          }>`select nullif(current_setting('app.tenant_id', true), '') as id`.execute(
            db,
          )
        ).rows[0]?.id,
      ).toBeNull();
    },
  );
  it.each(["user_missing", "user_b1"])(
    "requires a unique tenant-local user %s",
    async (user) => {
      await expect(
        createNeonConsoleFactory(db)
          .forTenant(scope(A, user))
          .list("audit", { limit: 20 }),
      ).rejects.toMatchObject({ code: "forbidden" });
    },
  );
  it.each([
    "not-base64",
    btoa('{"at":"bad","id":"x"}'),
    btoa(
      '{"at":"2026-11-29T00:00:00.000Z","id":"11111111-1111-4111-8111-111111111111","tenant":"spoof"}',
    ),
  ])("rejects malformed cursor", async (cursor) => {
    await expect(
      createNeonConsoleFactory(db)
        .forTenant(scope())
        .list("audit", { limit: 20, cursor }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });
});
