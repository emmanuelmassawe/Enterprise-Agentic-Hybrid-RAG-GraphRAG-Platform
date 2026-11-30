import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createPgConfig } from "@electric-sql/pglite/node-postgres";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import pg from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { annCandidateLimit, orderedAnnCandidates } from "./ann.js";
import {
  createNeonRetrievalFactories,
  vectorAnnQuery,
} from "./stores/retrieval.js";
import { createNeonEntityLinkerFactory } from "./stores/entities.js";
import type { Database } from "./schema.js";
import { withTenant } from "./tenant.js";
import { loadPolicies } from "../../deps.js";
import { scopeFor } from "../../testing/fakes.js";

const root = new URL("../../../../../", import.meta.url);
const read = (path: string) =>
  readFileSync(new URL(path, root), "utf8").replace(/^\\.*$/gm, "");
const policy = loadPolicies().retrieval;
const scope = scopeFor({ tenantId: "11111111-1111-4111-8111-111111111111" });
const embedding = Array.from({ length: 768 }, () => 0.01);
const CHUNK = "ffffffff-0000-4000-8000-000000000001";
const DOC = "dddddddd-0000-4000-8000-000000000001";
let engine: PGlite, db: Kysely<Database>;

describe("bounded relaxed ANN ordering on embedded PostgreSQL", () => {
  beforeAll(async () => {
    engine = new PGlite({ extensions: { vector, pg_trgm, pgcrypto } });
    for (const file of readdirSync(new URL("db/migrations/", root))
      .filter((f) => f.endsWith(".sql"))
      .sort())
      await engine.exec(read(`db/migrations/${file}`));
    await engine.exec(read("db/tests/seed_two_tenants.sql"));
    await engine.exec("SET ROLE app_user");
    db = new Kysely<Database>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...createPgConfig(engine), max: 1 }),
      }),
    });
  }, 120000);
  afterAll(async () => {
    await db?.destroy();
    await engine?.close();
  });

  it("sorts an intentionally out-of-order pool before applying top-k", async () => {
    // A deterministic regression independent of randomized HNSW graph levels.
    // An early LIMIT 2 would lose 'middle' and incorrectly keep 'far'.
    const result = await orderedAnnCandidates(
      sql<{
        id: string;
        distance: number;
      }>`select * from (values ('far', 0.9::float8), ('near', 0.1::float8), ('middle', 0.3::float8)) as candidates(id, distance) limit 3`,
      2,
    ).execute(db);
    expect(result.rows.map((r) => r.id)).toEqual(["near", "middle"]);
  });
  it("uses a stable id tie-break only outside the index candidate query", async () => {
    const result = await orderedAnnCandidates(
      sql<{
        id: string;
        distance: number;
      }>`select * from (values ('b', 0.1::float8), ('a', 0.1::float8)) as candidates(id, distance)`,
      1,
    ).execute(db);
    expect(result.rows.map((r) => r.id)).toEqual(["a"]);
  });
  it("pins materialization, the PostgreSQL 17 sort, bounded pool and final k in the actual vector SQL", () => {
    const query = vectorAnnQuery(
      "[1,0]",
      10,
      policy.annCandidateMultiplier,
      sql`c.tenant_id = ${scope.tenantId}`,
    ).compile(db);
    expect(query.sql).toMatch(/with relaxed_candidates as materialized/i);
    expect(query.sql).toMatch(
      /where c\.tenant_id = \$\d+[\s\S]*order by c\.embedding <=>/i,
    );
    expect(query.sql).toMatch(/order by distance \+ 0, id limit/i);
    expect(query.parameters.slice(-2)).toEqual([
      10 * policy.annCandidateMultiplier,
      10,
    ]);
  });
  it("keeps SQL acceptance multiplier in sync with policy and bundled defaults", () => {
    const sqlGate = read("db/tests/filtered_ann_recall.sql");
    const constant = sqlGate.match(
      /candidate_multiplier\s+constant int\s*:=\s*(\d+)/,
    );
    expect(Number(constant?.[1])).toBe(policy.annCandidateMultiplier);
    expect(sqlGate).toContain("recall_on < 0.8");
    expect(sqlGate).toContain("raw relaxed LIMIT-k control");
  });
  it.each([
    [0, 4],
    [-1, 4],
    [1.5, 4],
    [1001, 4],
    [10, 0],
    [10, 9],
    [10, 1.5],
    [Number.NaN, 4],
    [10, Number.POSITIVE_INFINITY],
  ])(
    "rejects unbounded or malformed candidate budgets (%s,%s)",
    (k, multiplier) => {
      expect(() => annCandidateLimit(k, multiplier)).toThrow(
        "invalid_ann_candidate_budget",
      );
    },
  );
  it("queries the real vector adapter with tenant/ACL/document predicates inside the pool", async () => {
    const store = createNeonRetrievalFactories(db, {
      lexicalAdapter: "tsvector",
      annCandidateMultiplier: policy.annCandidateMultiplier,
    }).vector.forTenant(scope);
    const rows = await store.search({
      embedding,
      k: 10,
      principalKeys: [],
      includeQuarantined: false,
    });
    expect(rows.map((r) => r.id)).toEqual([CHUNK]);
    expect(rows[0]?.score).toBeCloseTo(1, 5);
    expect(
      await store.search({
        embedding,
        k: 10,
        principalKeys: [],
        includeQuarantined: false,
        documentIds: ["dddddddd-0000-4000-8000-000000000003"],
      }),
    ).toEqual([]);
  });
  it("preserves quarantine filtering before candidates are returned", async () => {
    const store = createNeonRetrievalFactories(db, {
      lexicalAdapter: "tsvector",
      annCandidateMultiplier: policy.annCandidateMultiplier,
    }).vector.forTenant(scope);
    try {
      await withTenant(db, scope.tenantId, (tx) =>
        sql`update chunks set flags = array['injection_suspected']::text[] where id = ${CHUNK}::uuid`.execute(
          tx,
        ),
      );
      expect(
        await store.search({
          embedding,
          k: 10,
          principalKeys: [],
          includeQuarantined: false,
          documentIds: [DOC],
        }),
      ).toEqual([]);
      expect(
        (
          await store.search({
            embedding,
            k: 10,
            principalKeys: [],
            includeQuarantined: true,
            documentIds: [DOC],
          })
        ).map((r) => r.id),
      ).toEqual([CHUNK]);
    } finally {
      await withTenant(db, scope.tenantId, (tx) =>
        sql`update chunks set flags = '{}'::text[] where id = ${CHUNK}::uuid`.execute(
          tx,
        ),
      );
    }
  });
  it("executes the entity semantic candidate query without widening tenant scope", async () => {
    const linker = createNeonEntityLinkerFactory(
      db,
      policy.annCandidateMultiplier,
    ).forTenant(scope);
    const rows = await linker.link({ query: "zzzzzz", embedding, k: 2 });
    expect(rows.map((r) => r.id)).toEqual([
      "abcdabcd-0000-4000-8000-000000000001",
      "abcdabcd-0000-4000-8000-000000000002",
    ]);
    expect(rows.every((r) => r.matchedBy === "embedding")).toBe(true);
  });
});
