import { Pool, neonConfig, type PoolClient, type PoolConfig } from "@neondatabase/serverless";
import {
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type Kysely,
  type QueryCompiler,
  type QueryResult,
} from "kysely";
import type { Database } from "./schema.js";

/**
 * Kysely dialect over the Neon **WebSocket Pool** (ADR-0010).
 *
 * Why not the HTTP driver (`neon()`) or `kysely-neon`? Tenant isolation needs
 * `SET LOCAL app.tenant_id` in the *same transaction* as the queries
 * (agent.md §12.3 rule 1), i.e. interactive transactions. `kysely-neon` v3
 * explicitly throws on `beginTransaction` ("doesn't support interactive
 * transactions"), and the HTTP driver has no session state at all. The
 * WebSocket Pool gives real `BEGIN … SET LOCAL … COMMIT` on Workers.
 *
 * `webSocketConstructor` is set from the global `WebSocket`, which exists in
 * both the Workers runtime and Node ≥ 22 (integration tests).
 */

class PoolConnection implements DatabaseConnection {
  constructor(private readonly client: PoolClient) {}

  async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
    const result = await this.client.query(compiled.sql, [...compiled.parameters]);
    const rowCount = typeof result.rowCount === "number" ? result.rowCount : undefined;
    return {
      rows: result.rows as R[],
      numAffectedRows: rowCount === undefined ? undefined : BigInt(rowCount),
    };
  }

  /**
   * Not supported: the WebSocket pool has no server-side cursor, and nothing in
   * v1 streams a result set (§17: no speculative capability).
   */
  streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("NeonPoolDialect does not support streaming queries");
  }

  /** Raw statement used for BEGIN/COMMIT/ROLLBACK and SET LOCAL. */
  async exec(statement: string): Promise<void> {
    await this.client.query(statement);
  }

  async release(): Promise<void> {
    this.client.release();
  }
}

class NeonPoolDriver implements Driver {
  constructor(private readonly pool: Pool) {}

  async init(): Promise<void> {
    if (neonConfig.webSocketConstructor === undefined && typeof WebSocket !== "undefined") {
      neonConfig.webSocketConstructor = WebSocket;
    }
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    return new PoolConnection(await this.pool.connect());
  }

  async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await (connection as PoolConnection).exec("BEGIN");
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await (connection as PoolConnection).exec("COMMIT");
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await (connection as PoolConnection).exec("ROLLBACK");
  }

  async releaseConnection(connection: DatabaseConnection): Promise<void> {
    await (connection as PoolConnection).release();
  }

  async destroy(): Promise<void> {
    await this.pool.end();
  }
}

export interface NeonPoolDialectConfig {
  connectionString: string;
  /** Small pool: every Worker isolate holds its own connections (§14.7). */
  max?: number;
  poolOptions?: PoolConfig;
}

export class NeonPoolDialect implements Dialect {
  constructor(private readonly config: NeonPoolDialectConfig) {}

  createAdapter(): DialectAdapter {
    return new PostgresAdapter();
  }

  createDriver(): Driver {
    const pool = new Pool({
      connectionString: this.config.connectionString,
      max: this.config.max ?? 3,
      ...this.config.poolOptions,
    });
    return new NeonPoolDriver(pool);
  }

  createIntrospector(db: Kysely<Database>): DatabaseIntrospector {
    return new PostgresIntrospector(db);
  }

  createQueryCompiler(): QueryCompiler {
    return new PostgresQueryCompiler();
  }
}
