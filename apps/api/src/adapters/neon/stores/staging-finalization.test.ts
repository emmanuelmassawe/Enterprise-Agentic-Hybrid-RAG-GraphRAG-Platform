import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const ROOT = new URL("../../../../../../", import.meta.url);
const contract = readFileSync(
  new URL("db/tests/schema_contract.sql", ROOT),
  "utf8",
).replace(/^\\.*$/gm, "");
const roleCheck = readFileSync(
  new URL("db/tests/staging_app_role.sql", ROOT),
  "utf8",
);

// PostgreSQL transaction/role semantics, not a Neon/libpq authentication test.
// Python tests separately assert that the actual psql wrapper encloses FINALIZE
// and this unmodified schema contract in BEGIN/COMMIT, before actual app login.
describe("staging NOLOGIN finalization on embedded PostgreSQL", () => {
  let engine: PGlite;
  beforeAll(async () => {
    engine = new PGlite({ extensions: { vector, pg_trgm, pgcrypto } });
    await engine.exec("CREATE ROLE app_user NOLOGIN NOBYPASSRLS;");
    const dir = new URL("db/migrations/", ROOT);
    for (let round = 0; round < 2; round++)
      for (const file of readdirSync(dir)
        .filter((f) => f.endsWith(".sql"))
        .sort())
        await engine.exec(readFileSync(new URL(file, dir), "utf8"));
  }, 120000);
  beforeEach(async () => {
    await engine.exec("ALTER ROLE app_user NOLOGIN PASSWORD NULL;");
  });
  afterAll(async () => {
    await engine?.close();
  });
  async function roleState() {
    const result = await engine.query<{
      rolcanlogin: boolean;
      rolbypassrls: boolean;
      rolpassword: string | null;
    }>(
      "SELECT rolcanlogin, rolbypassrls, rolpassword FROM pg_authid WHERE rolname = 'app_user'",
    );
    return result.rows[0];
  }

  it("reproduces the old schema-before-login failure after all migrations", async () => {
    await expect(engine.exec(roleCheck)).resolves.toBeDefined();
    await expect(engine.exec(contract)).rejects.toThrow(
      "app_user must be able to LOG IN",
    );
    expect(await roleState()).toMatchObject({
      rolcanlogin: false,
      rolpassword: null,
    });
  });

  it("commits login/password only when the unchanged full schema contract passes", async () => {
    await engine.exec("BEGIN;");
    try {
      await engine.exec(roleCheck);
      await engine.exec(
        "ALTER ROLE app_user LOGIN PASSWORD 'synthetic-test-only-12345678901234567890';",
      );
      await engine.exec(contract);
      await engine.exec("COMMIT;");
    } catch (error) {
      await engine.exec("ROLLBACK;");
      throw error;
    }
    const state = await roleState();
    expect(state?.rolcanlogin).toBe(true);
    expect(state?.rolbypassrls).toBe(false);
    expect(state?.rolpassword).toBeTruthy();
  });

  it("rolls back password and LOGIN when a real schema contract assertion fails", async () => {
    // Simulate pre-existing schema drift, committed before finalization.
    await engine.exec(
      "ALTER TABLE documents RENAME COLUMN current_version_id TO missing_current_version_id;",
    );
    try {
      await engine.exec("BEGIN;");
      await engine.exec(roleCheck);
      await engine.exec(
        "ALTER ROLE app_user LOGIN PASSWORD 'synthetic-test-only-12345678901234567890';",
      );
      await expect(engine.exec(contract)).rejects.toThrow(
        "documents.current_version_id is missing",
      );
    } finally {
      // psql ON_ERROR_STOP exits/closes on failure; PostgreSQL rolls back the
      // open transaction. Embedded tests explicitly close it with ROLLBACK.
      await engine.exec("ROLLBACK;");
      await engine.exec(
        "ALTER TABLE documents RENAME COLUMN missing_current_version_id TO current_version_id;",
      );
    }
    expect(await roleState()).toMatchObject({
      rolcanlogin: false,
      rolpassword: null,
    });
  });

  it("preserves the previous login/password on failed rotation", async () => {
    await engine.exec(
      "ALTER ROLE app_user LOGIN PASSWORD 'synthetic-original-password-1234567890';",
    );
    const original = await roleState();
    await engine.exec("BEGIN;");
    try {
      await engine.exec(
        "ALTER ROLE app_user LOGIN PASSWORD 'synthetic-replacement-password-1234567890';",
      );
      await engine.exec(
        "ALTER TABLE documents RENAME COLUMN current_version_id TO missing_current_version_id;",
      );
      await expect(engine.exec(contract)).rejects.toThrow(
        "documents.current_version_id is missing",
      );
    } finally {
      await engine.exec("ROLLBACK;");
    }
    expect(await roleState()).toEqual(original);
    await expect(engine.exec(contract)).resolves.toBeDefined();
  });
});
