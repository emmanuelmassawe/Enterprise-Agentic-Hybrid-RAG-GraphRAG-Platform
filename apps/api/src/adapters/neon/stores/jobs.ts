import { sql, type Kysely } from "kysely";
import type {
  IngestionJobRow,
  IngestionJobStore,
  IngestionJobStoreFactory,
  TenantScope,
} from "../../../ports/index.js";
import type { Database } from "../schema.js";
import { withTenant, type TenantDb } from "../tenant.js";

/**
 * Ingestion job store (agent.md §7.1): Neon holds authoritative progress so a
 * lost queue message or a dead worker can be reconciled without polling.
 */

function mapJob(row: Record<string, unknown>): IngestionJobRow {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    versionId: String(row.version_id),
    kind: String(row.kind),
    stage: row.stage as IngestionJobRow["stage"],
    status: row.status as IngestionJobRow["status"],
    attempts: Number(row.attempts),
    errorCode: (row.error_code as string | null) ?? null,
    errorDetail: (row.error_detail as string | null) ?? null,
    lockedUntil: (row.locked_until as Date | null) ?? null,
    startedAt: (row.started_at as Date | null) ?? null,
    finishedAt: (row.finished_at as Date | null) ?? null,
    stats: (row.stats as Record<string, unknown>) ?? {},
  };
}

class NeonIngestionJobStore implements IngestionJobStore {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
  ) {}

  private run<T>(fn: (tx: TenantDb) => Promise<T>): Promise<T> {
    return withTenant(this.db, this.scope.tenantId, fn);
  }

  async create(params: { versionId: string; kind: string }): Promise<IngestionJobRow> {
    return this.run(async (tx) => {
      const row = await sql<Record<string, unknown>>`
        insert into ingestion_jobs (tenant_id, version_id, kind, stage, status, attempts, started_at)
        values (${this.scope.tenantId}, ${params.versionId}, ${params.kind}, 'fetch', 'queued', 0, now())
        returning *
      `.execute(tx);
      const created = row.rows[0];
      if (!created) throw new Error("failed to create ingestion job");
      return mapJob(created);
    });
  }

  async getLatestForVersion(versionId: string): Promise<IngestionJobRow | null> {
    return this.run(async (tx) => {
      const row = await sql<Record<string, unknown>>`
        select * from ingestion_jobs
        where tenant_id = ${this.scope.tenantId} and version_id = ${versionId}
        order by created_at desc, id desc
        limit 1
      `.execute(tx);
      return row.rows[0] ? mapJob(row.rows[0]) : null;
    });
  }

  async update(params: {
    jobId: string;
    stage?: IngestionJobRow["stage"];
    status?: string;
    errorCode?: string | null;
    errorDetail?: string | null;
    attempts?: number;
    stats?: Record<string, unknown>;
  }): Promise<void> {
    await this.run(async (tx) => {
      // Boring column updates through the builder: values are always bound as
      // parameters, never concatenated into SQL (§12.3 rule 3).
      await tx
        .updateTable("ingestion_jobs")
        .set({
          ...(params.stage !== undefined ? { stage: params.stage } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.errorCode !== undefined ? { error_code: params.errorCode } : {}),
          ...(params.errorDetail !== undefined ? { error_detail: params.errorDetail } : {}),
          ...(params.attempts !== undefined ? { attempts: params.attempts } : {}),
          ...(params.stats !== undefined ? { stats: params.stats } : {}),
          ...(params.status === "running" ? { started_at: new Date() } : {}),
          ...(params.status === "done" || params.status === "failed"
            ? { finished_at: new Date() }
            : {}),
          updated_at: new Date(),
        })
        .where("id", "=", params.jobId)
        .where("tenant_id", "=", this.scope.tenantId)
        .execute();
    });
  }
}

export function createNeonIngestionJobStoreFactory(db: Kysely<Database>): IngestionJobStoreFactory {
  return { forTenant: (scope) => new NeonIngestionJobStore(db, scope) };
}
