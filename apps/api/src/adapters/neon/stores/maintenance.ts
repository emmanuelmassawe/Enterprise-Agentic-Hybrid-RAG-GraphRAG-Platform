import { sql, type Kysely } from "kysely";
import type { Database } from "../schema.js";
import type { MaintenanceStoreFactory } from "../../../ports/maintenance.js";
import { withTenant } from "../tenant.js";

export function createNeonMaintenanceFactory(
  db: Kysely<Database>,
): MaintenanceStoreFactory {
  return {
    forTenant: (scope) => ({
      sweep: async (input) => {
        if (
          !Number.isSafeInteger(input.batchSize) ||
          input.batchSize < 1 ||
          input.batchSize > 1000 ||
          !Number.isFinite(Date.parse(input.before))
        )
          throw new Error("invalid_maintenance_budget");
        return withTenant(db, scope.tenantId, async (tx) => {
          const expired = await sql`with victims as (
        select id from agent_runs where tenant_id = ${scope.tenantId} and status = 'running' and (lease_expires_at is null or lease_expires_at <= clock_timestamp()) order by created_at, id limit ${input.batchSize} for update skip locked
      ) update agent_runs set status = 'failed', error_code = 'run_expired', usage_estimated = true, lease_expires_at = null where tenant_id = ${scope.tenantId} and id in (select id from victims) returning id`.execute(
            tx,
          );
          const old = await sql<{
            id: string;
          }>`select id from agent_runs where tenant_id = ${scope.tenantId} and status <> 'running' and created_at < ${input.before}::timestamptz order by created_at, id limit ${input.batchSize} for update skip locked`.execute(
            tx,
          );
          const ids = old.rows.map((r) => r.id);
          let messages = 0;
          if (ids.length) {
            const removed =
              await sql`delete from messages where tenant_id = ${scope.tenantId} and run_id = any(${ids}::uuid[]) returning id`.execute(
                tx,
              );
            messages += removed.rows.length;
            await sql`delete from agent_runs where tenant_id = ${scope.tenantId} and id = any(${ids}::uuid[])`.execute(
              tx,
            );
          }
          const orphanMessages = await sql`with victims as (
        select id from messages where tenant_id = ${scope.tenantId} and run_id is null and created_at < ${input.before}::timestamptz order by created_at, id limit ${input.batchSize} for update skip locked
      ) delete from messages where tenant_id = ${scope.tenantId} and id in (select id from victims) returning id`.execute(
            tx,
          );
          messages += orphanMessages.rows.length;
          const guards = await sql`with victims as (
        select id from guardrail_events where tenant_id = ${scope.tenantId} and at < ${input.before}::timestamptz order by at, id limit ${input.batchSize} for update skip locked
      ) delete from guardrail_events where tenant_id = ${scope.tenantId} and id in (select id from victims) returning id`.execute(
            tx,
          );
          const conversations = await sql`with victims as (
        select c.id from conversations c where c.tenant_id = ${scope.tenantId} and c.created_at < ${input.before}::timestamptz
          and not exists (select 1 from messages m where m.tenant_id = c.tenant_id and m.conversation_id = c.id)
          and not exists (select 1 from agent_runs r where r.tenant_id = c.tenant_id and r.conversation_id = c.id)
        order by c.created_at, c.id limit ${input.batchSize} for update skip locked
      ) delete from conversations where tenant_id = ${scope.tenantId} and id in (select id from victims) returning id`.execute(
            tx,
          );
          return {
            expired: expired.rows.length,
            runs: ids.length,
            messages,
            guards: guards.rows.length,
            conversations: conversations.rows.length,
          };
        });
      },
    }),
  };
}
