import { Kysely } from "kysely";
import type { Backend, HealthStore } from "../../ports/index.js";
import { NeonPoolDialect } from "./dialect.js";
import { createNeonHealthStore } from "./health.js";
import type { Database } from "./schema.js";
import { createNeonEmbeddingSpaceStore } from "./stores/embedding-space.js";
import { createNeonDocumentStoreFactory } from "./stores/documents.js";
import { createNeonIngestionJobStoreFactory } from "./stores/jobs.js";
import { createNeonRetrievalFactories, type RetrievalAdapterOptions } from "./stores/retrieval.js";
import { createNeonUsageStoreFactory } from "./stores/usage.js";

/**
 * Neon backend wiring (agent.md §18 adapters layer).
 *
 * One Kysely instance per Worker isolate; stores are created per request with
 * the verified tenant scope, so a store instance can never be reused across
 * tenants by accident.
 */
/** Neon's implementation of the `Backend` port, plus lifecycle handles. */
export interface NeonBackend extends Backend {
  db: Kysely<Database>;
  health: HealthStore;
  destroy(): Promise<void>;
}

export function createNeonBackend(
  connectionString: string,
  opts: RetrievalAdapterOptions & { poolMax?: number } = { lexicalAdapter: "tsvector" },
): NeonBackend {
  const db = new Kysely<Database>({
    dialect: new NeonPoolDialect({ connectionString, max: opts.poolMax ?? 3 }),
  });
  const retrieval = createNeonRetrievalFactories(db, opts);
  return {
    db,
    documents: createNeonDocumentStoreFactory(db),
    jobs: createNeonIngestionJobStoreFactory(db),
    usage: createNeonUsageStoreFactory(db),
    embeddingSpaces: createNeonEmbeddingSpaceStore(db),
    vector: retrieval.vector,
    lexical: retrieval.lexical,
    hydrator: retrieval.hydrator,
    health: createNeonHealthStore(db),
    destroy: async () => {
      await db.destroy();
    },
  };
}

export type { Database };
export { withTenant, withTenantReadOnly, assertTenantId } from "./tenant.js";
export { halfvecLiteral } from "./stores/retrieval.js";
export { encodeCursor, decodeCursor } from "./stores/documents.js";
