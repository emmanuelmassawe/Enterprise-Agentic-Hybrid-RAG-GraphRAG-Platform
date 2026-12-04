import { sql, type Kysely } from "kysely";
import type { HealthStore } from "../../ports/index.js";
import type { Database } from "./schema.js";
import { withTenantReadOnly } from "./tenant.js";

/**
 * Health + warm-up (agent.md §15.4).
 *
 * Neon scales to zero after ~5 minutes idle and cannot be pinned on Free, so
 * the console calls `POST /v1/warmup` when it opens. The warm-up is a `select
 * 1` plus one cheap tenant-scoped touch — never a periodic keep-alive cron,
 * which would burn CU-hours (§14.7).
 */
export class NeonHealthStore implements HealthStore {
  constructor(private readonly db: Kysely<Database>) {}

  async ping(): Promise<boolean> {
    try {
      const result = await sql<{ ok: number }>`select 1 as ok`.execute(this.db);
      return Number(result.rows[0]?.ok ?? 0) === 1;
    } catch {
      return false;
    }
  }

  async warm(tenantId: string): Promise<{ latencyMs: number }> {
    const started = Date.now();
    // RLS context must be LOCAL to the same transaction as tenant reads.
    // EXISTS touches at most one active chunk; count(*) LIMIT 1 still scans
    // every matching chunk because LIMIT applies after the aggregate.
    await withTenantReadOnly(this.db, tenantId, async (tx) => {
      await sql`
        select (select corpus_version from tenants where id = ${tenantId}) as corpus_version,
               exists(select 1 from chunks where tenant_id = ${tenantId} and is_active limit 1) as has_chunks
      `.execute(tx);
    });
    return { latencyMs: Math.max(0, Date.now() - started) };
  }
}

export function createNeonHealthStore(db: Kysely<Database>): HealthStore {
  return new NeonHealthStore(db);
}
