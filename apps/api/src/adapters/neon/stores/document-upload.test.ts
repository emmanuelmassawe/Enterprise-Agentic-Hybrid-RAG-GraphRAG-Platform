import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createNeonDocumentStoreFactory } from "./documents.js";
import { createNeonEmbeddingSpaceStore } from "./embedding-space.js";
import { withTenant } from "../tenant.js";
import { UploadIdentityError, EmbeddingSpaceNotProvisionedError, type TenantScope, type CreateUploadInput } from "../../../ports/index.js";
import type { Database } from "../schema.js";

const ROOT = new URL("../../../../../../", import.meta.url);
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const USER = "aaaaaaaa-0000-4000-8000-000000000001";
const SPACE = "cccccccc-0000-4000-8000-000000000001";
let engine: PGlite;
let db: Kysely<Database>;
const queries: string[] = [];
const scope = (userId = "user_a1", tenantId = A): TenantScope => ({
  tenantId, userId, role: "member", roles: ["member"], plan: "free", requestId: "doc-test",
});
const input = (): CreateUploadInput => ({
  documentId: crypto.randomUUID(), versionId: crypto.randomUUID(), version: 1,
  title: "Synthetic offline upload", mimeType: "application/pdf", sizeBytes: 100,
  sha256: "a".repeat(64), visibility: "tenant", acl: [], r2Key: "synthetic/original.pdf", embeddingSpaceId: SPACE,
});
async function rows(id: string) {
  return withTenant(db, A, async (tx) => {
    const docs = await sql<{ count: string }>`select count(*) from documents where tenant_id = ${A} and id = ${id}`.execute(tx);
    const versions = await sql<{ count: string }>`select count(*) from document_versions where tenant_id = ${A} and document_id = ${id}`.execute(tx);
    const acl = await sql<{ count: string }>`select count(*) from document_acl where tenant_id = ${A} and document_id = ${id}`.execute(tx);
    return [docs, versions, acl].map((r) => Number(r.rows[0]?.count));
  });
}

// Real migrated PostgreSQL/RLS via WASM. No Neon, R2, Clerk, Python host or models.
describe("document upload prerequisites as app_user", () => {
  beforeAll(async () => {
    engine = new PGlite({ extensions: { vector, pg_trgm, pgcrypto } });
    for (const name of readdirSync(new URL("db/migrations/", ROOT)).filter((f) => f.endsWith(".sql")).sort()) {
      await engine.exec(readFileSync(new URL(`db/migrations/${name}`, ROOT), "utf8"));
    }
    await engine.exec(readFileSync(new URL("db/tests/seed_two_tenants.sql", ROOT), "utf8").replace(/^\\.*$/gm, ""));
    db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: new pg.Pool({ ...createPgConfig(engine), max: 1 }) }),
      log(e) { if (e.level === "query") queries.push(e.query.sql); },
    });
    await sql`set role app_user`.execute(db);
  }, 120000);
  beforeEach(async () => {
    expect((await sql<{ who: string }>`select current_user as who`.execute(db)).rows[0]?.who).toBe("app_user");
    queries.length = 0;
  });
  afterAll(async () => { await db?.destroy(); await engine?.close(); });

  it.each(["user_a1", USER])("resolves tenant-local identity %s to UUID before insert", async (subject) => {
    const data = input();
    await createNeonDocumentStoreFactory(db).forTenant(scope(subject)).createUpload(data);
    const stored = await createNeonDocumentStoreFactory(db).forTenant(scope()).get(data.documentId);
    expect(stored?.document.createdBy).toBe(USER);
    expect(stored?.document.tenantId).toBe(A);
    expect(stored?.document.status).toBe("pending_upload");
    expect(await rows(data.documentId)).toEqual([1, 1, 0]);
  });

  it.each(["user_unknown", "user_b1", "bbbbbbbb-0000-4000-8000-000000000001"])("rejects unmapped or foreign identity %s without partial upload", async (subject) => {
    const data = input();
    await expect(createNeonDocumentStoreFactory(db).forTenant(scope(subject)).createUpload(data)).rejects.toBeInstanceOf(UploadIdentityError);
    expect(await rows(data.documentId)).toEqual([0, 0, 0]);
    expect(queries.some((q) => /insert into "documents"/i.test(q))).toBe(false);
  });

  it("does not fall back to an identity in another tenant", async () => {
    const data = { ...input(), embeddingSpaceId: SPACE };
    await expect(createNeonDocumentStoreFactory(db).forTenant(scope("user_a1", B)).createUpload(data)).rejects.toBeInstanceOf(UploadIdentityError);
  });

  it.each(["user_a1", USER])("rejects duplicate/internal-external collision %s instead of choosing a user", async (subject) => {
    const duplicate = crypto.randomUUID();
    await withTenant(db, A, (tx) => sql`insert into users (id, tenant_id, external_user_id, email, role) values (${duplicate}, ${A}, ${subject}, ${duplicate + "@synthetic.invalid"}, 'member')`.execute(tx));
    const data = input();
    try {
      await expect(createNeonDocumentStoreFactory(db).forTenant(scope(subject)).createUpload(data)).rejects.toBeInstanceOf(UploadIdentityError);
      expect(await rows(data.documentId)).toEqual([0, 0, 0]);
    } finally {
      await withTenant(db, A, (tx) => sql`delete from users where id = ${duplicate} and tenant_id = ${A}`.execute(tx));
    }
  });

  it("same external subject in another tenant neither conflicts nor changes ownership", async () => {
    const duplicate = crypto.randomUUID();
    await withTenant(db, B, (tx) => sql`insert into users (id, tenant_id, external_user_id, email, role) values (${duplicate}, ${B}, 'user_a1', ${duplicate + "@synthetic.invalid"}, 'member')`.execute(tx));
    try {
      const data = input();
      await createNeonDocumentStoreFactory(db).forTenant(scope()).createUpload(data);
      expect((await createNeonDocumentStoreFactory(db).forTenant(scope()).get(data.documentId))?.document.createdBy).toBe(USER);
      expect(await createNeonDocumentStoreFactory(db).forTenant(scope("user_a1", B)).get(data.documentId)).toBeNull();
    } finally {
      await withTenant(db, B, (tx) => sql`delete from users where id = ${duplicate} and tenant_id = ${B}`.execute(tx));
    }
  });

  it("reads existing current version as well as pending-upload latest version", async () => {
    const stored = await createNeonDocumentStoreFactory(db).forTenant(scope()).get("dddddddd-0000-4000-8000-000000000001");
    expect(stored?.version?.id).toBe("eeeeeeee-0000-4000-8000-000000000001");
  });

  it("rolls back document when version insertion fails", async () => {
    const data = { ...input(), embeddingSpaceId: crypto.randomUUID() };
    await expect(createNeonDocumentStoreFactory(db).forTenant(scope()).createUpload(data)).rejects.toThrow();
    expect(await rows(data.documentId)).toEqual([0, 0, 0]);
  });

  const contract = { provider: "gemini", model: "text-embedding-001", dims: 768, taskDoc: "RETRIEVAL_DOCUMENT" as const, taskQuery: "RETRIEVAL_QUERY" as const, normalized: true };
  it("asserts provisioned global embedding space using SELECT only", async () => {
    expect(await createNeonEmbeddingSpaceStore(db).ensure(contract)).toBe(SPACE);
    expect(queries.some((q) => /insert|update|delete/i.test(q))).toBe(false);
  });
  it.each([
    { model: "unprovisioned-model" }, { provider: "unprovisioned-provider" },
    { dims: 1536 }, { taskDoc: "OTHER" }, { taskQuery: "OTHER" }, { normalized: false },
  ])("fails closed on unprovisioned or mismatched space %j without mutation", async (patch) => {
    await expect(createNeonEmbeddingSpaceStore(db).ensure({ ...contract, ...patch })).rejects.toBeInstanceOf(EmbeddingSpaceNotProvisionedError);
    expect(queries.some((q) => /insert|update|delete/i.test(q))).toBe(false);
  });
});
