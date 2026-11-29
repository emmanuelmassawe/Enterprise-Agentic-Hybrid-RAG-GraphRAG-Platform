import { sql, type Kysely } from "kysely";
import type { EmbeddingSpaceStore } from "../../../ports/index.js";
import type { Database } from "../schema.js";

/**
 * `embedding_spaces` (agent.md §6.1) is a global reference table: it records
 * the vector contract (model, dims, task types, normalization) so ingest-time
 * and query-time can never silently use different spaces. Changing the
 * embedding model is a one-way door (new space + backfill + dual-read).
 */
class NeonEmbeddingSpaceStore implements EmbeddingSpaceStore {
  constructor(private readonly db: Kysely<Database>) {}

  async ensure(params: {
    provider: string;
    model: string;
    dims: number;
    taskDoc: string;
    taskQuery: string;
    normalized: boolean;
  }): Promise<string> {
    const row = await sql<{ id: string }>`
      insert into embedding_spaces (provider, model, dims, task_doc, task_query, normalized)
      values (${params.provider}, ${params.model}, ${params.dims},
              ${params.taskDoc}, ${params.taskQuery}, ${params.normalized})
      on conflict (provider, model, dims, task_doc, task_query)
        do update set normalized = excluded.normalized
      returning id
    `.execute(this.db);
    const id = row.rows[0]?.id;
    if (!id) throw new Error("failed to resolve embedding space");
    return id;
  }

  async getActive(dims: number): Promise<{ id: string; model: string } | null> {
    const row = await sql<{ id: string; model: string }>`
      select id, model from embedding_spaces
      where dims = ${dims}
      order by created_at desc
      limit 1
    `.execute(this.db);
    const found = row.rows[0];
    return found ? { id: found.id, model: found.model } : null;
  }
}

export function createNeonEmbeddingSpaceStore(db: Kysely<Database>): EmbeddingSpaceStore {
  return new NeonEmbeddingSpaceStore(db);
}
