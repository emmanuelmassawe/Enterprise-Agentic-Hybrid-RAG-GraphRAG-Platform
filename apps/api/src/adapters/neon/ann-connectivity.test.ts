import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { describe, it, expect } from "vitest";

const root = new URL("../../../../../", import.meta.url);
const read = (path: string) =>
  readFileSync(new URL(path, root), "utf8").replace(/^\\.*$/gm, "");

// Native pgvector CI remains the primary gate. This adds embedded PostgreSQL
// coverage of actual migration/replay and the unchanged ANN acceptance SQL.
describe("chunk graph connectivity migration", () => {
  it("rebuilds the old graph once and passes every independent graph, without retries", async () => {
    const engine = new PGlite({ extensions: { vector, pg_trgm, pgcrypto } });
    try {
      for (const file of readdirSync(new URL("db/migrations/", root))
        .filter((f) => f.endsWith(".sql") && f < "0006")
        .sort())
        await engine.exec(read(`db/migrations/${file}`));
      await engine.exec(read("db/tests/ann_corpus.sql"));
      const migration = read("db/migrations/0006_chunks_hnsw_connectivity.sql");
      const graph = () =>
        engine.query<{ relfilenode: number; reloptions: string[] }>(
          "SELECT relfilenode, reloptions FROM pg_class WHERE relname='chunks_embedding_hnsw'",
        );
      const old = (await graph()).rows[0]!;
      await engine.exec(migration);
      const rebuilt = (await graph()).rows[0]!;
      expect(rebuilt.relfilenode).not.toBe(old.relfilenode);
      expect(rebuilt.reloptions).toEqual(
        expect.arrayContaining(["m=64", "ef_construction=256"]),
      );
      await engine.exec(migration);
      expect((await graph()).rows[0]).toEqual(rebuilt);
      await engine.exec(read("db/tests/schema_contract.sql"));
      for (let build = 0; build < 3; build++) {
        if (build > 0)
          await engine.exec(
            "RESET ROLE; REINDEX INDEX chunks_embedding_hnsw; ANALYZE chunks;",
          );
        await engine.exec("SET ROLE app_user;");
        await expect(
          engine.exec(read("db/tests/filtered_ann_recall.sql")),
        ).resolves.toBeDefined();
      }
    } finally {
      await engine.close();
    }
  }, 180000);
});
