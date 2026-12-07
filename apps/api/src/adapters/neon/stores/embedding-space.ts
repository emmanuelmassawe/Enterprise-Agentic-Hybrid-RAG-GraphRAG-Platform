import { sql, type Kysely } from "kysely";
import { EmbeddingSpaceNotProvisionedError, type EmbeddingSpaceStore } from "../../../ports/index.js";
import type { Database } from "../schema.js";

/**
 * `embedding_spaces` (agent.md §6.1) is a global reference table: it records
 * the vector contract (model, dims, task types, normalization) so ingest-time
 * and query-time can never silently use different spaces. Changing the
 * embedding model is a one-way door (new space + backfill + dual-read).
 * app_user is read-only here: ensure asserts an exact admin-provisioned contract,
 * never inserts/upserts or silently changes normalization at request time.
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
      select id from embedding_spaces
      where provider = ${params.provider} and model = ${params.model}
        and dims = ${params.dims} and task_doc = ${params.taskDoc}
        and task_query = ${params.taskQuery} and normalized = ${params.normalized}
      limit 1
    `.execute(this.db);
    const id = row.rows[0]?.id;
    if (!id) throw new EmbeddingSpaceNotProvisionedError();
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
