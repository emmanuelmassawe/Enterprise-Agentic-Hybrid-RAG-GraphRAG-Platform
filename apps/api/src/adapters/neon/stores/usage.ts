import { sql, type Kysely } from "kysely";
import type {
  TenantScope,
  UsageStore,
  UsageStoreFactory,
} from "../../../ports/index.js";
import type { StorageMetrics, UsageBucket, UsageEvent, GuardrailEvent } from "@platform/contracts";
import type { Database } from "../schema.js";
import { withTenant, type TenantDb } from "../tenant.js";

/**
 * Metering store (agent.md §14.3): append-only `usage_events` with a frozen
 * price snapshot, inserted idempotently because queue delivery is
 * at-least-once (§4.6). `ON CONFLICT (event_id) DO NOTHING` is what makes a
 * redelivered metering message harmless.
 */

class NeonUsageStore implements UsageStore {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly scope: TenantScope,
  ) {}

  private run<T>(fn: (tx: TenantDb) => Promise<T>): Promise<T> {
    return withTenant(this.db, this.scope.tenantId, fn);
  }

  async insertUsage(events: readonly UsageEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    return this.run(async (tx) => {
      const inserted = await tx
        .insertInto("usage_events")
        .values(
          events.map((e) => ({
            tenant_id: this.scope.tenantId,
            user_id: e.userId ?? null,
            run_id: e.runId ?? null,
            ts: new Date(e.ts),
            kind: e.kind,
            provider: e.provider ?? null,
            model: e.model ?? null,
            input_tokens: e.inputTokens,
            output_tokens: e.outputTokens,
            units: String(e.units),
            unit_price_snapshot: e.unitPriceSnapshot,
            cost_micro_usd: String(e.costMicroUsd),
            cached: e.cached,
            meta: { ...e.meta, jobId: e.jobId ?? null },
            event_id: e.eventId,
          })),
        )
        .onConflict((oc) => oc.column("event_id").doNothing())
        .returning(["id"])
        .execute();
      return inserted.length;
    });
  }

  async insertGuardrails(events: readonly GuardrailEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    return this.run(async (tx) => {
      const inserted = await tx
        .insertInto("guardrail_events")
        .values(
          events.map((e) => ({
            tenant_id: this.scope.tenantId,
            run_id: e.runId ?? null,
            stage: e.stage,
            guard_id: e.guardId,
            verdict: e.verdict,
            score: e.score ?? null,
            reasons: e.reasons,
            latency_ms: e.latencyMs ?? null,
            at: new Date(e.at),
          })),
        )
        .returning(["id"])
        .execute();
      return inserted.length;
    });
  }

  async summarize(params: {
    from: Date;
    to: Date;
    groupBy: "day" | "kind" | "model";
  }): Promise<{ buckets: UsageBucket[]; totalCostMicroUsd: number; totalEvents: number }> {
    return this.run(async (tx) => {
      const keyExpr =
        params.groupBy === "day"
          ? sql<string>`to_char(ts, 'YYYY-MM-DD')`
          : params.groupBy === "kind"
            ? sql<string>`kind`
            : sql<string>`coalesce(model, 'unknown')`;

      const rows = await sql<{
        key: string;
        cost: string;
        events: string;
        input_tokens: string;
        output_tokens: string;
      }>`
        select ${keyExpr} as key,
               sum(cost_micro_usd)::bigint as cost,
               count(*)::bigint as events,
               sum(input_tokens)::bigint as input_tokens,
               sum(output_tokens)::bigint as output_tokens
        from usage_events
        where tenant_id = ${this.scope.tenantId}
          and ts >= ${params.from.toISOString()}::timestamptz
          and ts < ${params.to.toISOString()}::timestamptz
        group by 1
        order by 1
      `.execute(tx);

      const buckets: UsageBucket[] = rows.rows.map((r) => ({
        key: r.key,
        costMicroUsd: Number(r.cost),
        events: Number(r.events),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
      }));
      return {
        buckets,
        totalCostMicroUsd: buckets.reduce((sum, b) => sum + b.costMicroUsd, 0),
        totalEvents: buckets.reduce((sum, b) => sum + b.events, 0),
      };
    });
  }

  async storageMetrics(): Promise<StorageMetrics> {
    return this.run(async (tx) => {
      const row = await sql<Record<string, string>>`
        select
          (select count(*)::text from documents
             where tenant_id = ${this.scope.tenantId}) as documents,
          (select count(*)::text from documents
             where tenant_id = ${this.scope.tenantId} and deleted_at is null) as active_documents,
          (select count(*)::text from chunks
             where tenant_id = ${this.scope.tenantId}) as chunks,
          (select count(*)::text from chunks
             where tenant_id = ${this.scope.tenantId} and is_active) as active_chunks,
          (select count(*)::text from chunks
             where tenant_id = ${this.scope.tenantId}
               and 'injection_suspected' = any(flags)) as quarantined_chunks,
          -- Project-wide sizes: Neon bills per project, not per tenant (§6.1
          -- capacity estimate). Per-tenant bytes are approximated below.
          (select (pg_total_relation_size('chunks') + pg_total_relation_size('documents')
                   + pg_total_relation_size('document_versions'))::text) as bytes_used,
          (select corpus_version::text from tenants
             where id = ${this.scope.tenantId}) as corpus_version
      `.execute(tx);
      const r = row.rows[0] ?? {};
      return {
        documents: Number(r.documents ?? 0),
        activeDocuments: Number(r.active_documents ?? 0),
        chunks: Number(r.chunks ?? 0),
        activeChunks: Number(r.active_chunks ?? 0),
        quarantinedChunks: Number(r.quarantined_chunks ?? 0),
        bytesUsed: Number(r.bytes_used ?? 0),
        corpusVersion: Number(r.corpus_version ?? 0),
      };
    });
  }
}

export function createNeonUsageStoreFactory(db: Kysely<Database>): UsageStoreFactory {
  return { forTenant: (scope) => new NeonUsageStore(db, scope) };
}
