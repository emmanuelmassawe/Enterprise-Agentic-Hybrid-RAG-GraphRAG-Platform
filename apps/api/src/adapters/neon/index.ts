import { createNeonConsoleFactory } from "./stores/console.js";
import { createNeonMaintenanceFactory } from "./stores/maintenance.js";
import { createNeonToolAuditFactory } from "./stores/tool-audit.js";
import { createNeonConversationStoreFactory } from "./stores/conversations.js";
import { Kysely } from "kysely";
import type {
  Backend,
  GraphIndexFactory,
  HealthStore,
} from "../../ports/index.js";
import { NeonPoolDialect } from "./dialect.js";
import { createNeonHealthStore } from "./health.js";
import type { Database } from "./schema.js";
import { createNeonEmbeddingSpaceStore } from "./stores/embedding-space.js";
import { createNeonEntityLinkerFactory } from "./stores/entities.js";
import { createNeonDocumentStoreFactory } from "./stores/documents.js";
import { createNeonIngestionJobStoreFactory } from "./stores/jobs.js";
import {
  createNeonRetrievalFactories,
  type RetrievalAdapterOptions,
} from "./stores/retrieval.js";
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

export interface NeonBackendOptions extends RetrievalAdapterOptions {
  poolMax?: number;
  /**
   * graph-api client factory (§5.3). Injected rather than built here because it
   * needs Tunnel + credential config the database layer knows nothing about;
   * absent means this deployment has no graph channel.
   */
  graph?: GraphIndexFactory;
}

export function createNeonBackend(
  connectionString: string,
  opts: NeonBackendOptions,
): NeonBackend {
  const db = new Kysely<Database>({
    dialect: new NeonPoolDialect({ connectionString, max: opts.poolMax ?? 3 }),
  });
  const retrieval = createNeonRetrievalFactories(db, opts);
  return {
    db,
    console: createNeonConsoleFactory(db),
    conversations: createNeonConversationStoreFactory(db),
    maintenance: createNeonMaintenanceFactory(db),
    toolAudit: createNeonToolAuditFactory(db),
    documents: createNeonDocumentStoreFactory(db),
    jobs: createNeonIngestionJobStoreFactory(db),
    usage: createNeonUsageStoreFactory(db),
    embeddingSpaces: createNeonEmbeddingSpaceStore(db),
    vector: retrieval.vector,
    lexical: retrieval.lexical,
    hydrator: retrieval.hydrator,
    health: createNeonHealthStore(db),
    // Entity linking lives in Neon, not Neo4j (§8.1): it is on the search hot
    // path and must survive a graph rebuild (§4.4 rule 1).
    entities: createNeonEntityLinkerFactory(db, opts.annCandidateMultiplier),
    ...(opts.graph ? { graph: opts.graph } : {}),
    destroy: async () => {
      await db.destroy();
    },
  };
}

export type { Database };
export { withTenant, withTenantReadOnly, assertTenantId } from "./tenant.js";
export { halfvecLiteral } from "./stores/retrieval.js";
export { encodeCursor, decodeCursor } from "./stores/documents.js";
