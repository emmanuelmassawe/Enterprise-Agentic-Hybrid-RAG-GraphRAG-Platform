import { sql, type Kysely } from "kysely";
import { AgentToolEventSchema, UuidSchema } from "@platform/contracts";
import type { ToolAuditStoreFactory } from "../../../ports/index.js";
import type { Database } from "../schema.js";
import { withTenant } from "../tenant.js";

/** Append-only, synchronous tool audit. Shape validation excludes raw data. */
export function createNeonToolAuditFactory(
  db: Kysely<Database>,
): ToolAuditStoreFactory {
  return {
    forTenant: (scope) => ({
      async record(runId, event) {
        const id = UuidSchema.parse(runId);
        const safe = AgentToolEventSchema.parse(event);
        await withTenant(db, scope.tenantId, async (tx) => {
          await sql`insert into audit_log (tenant_id, actor, action, target_type, target_id, meta) values (${scope.tenantId}::uuid, ${scope.userId}, ${`agent.tool.${safe.phase}`}, 'agent_run', ${id}, ${JSON.stringify(safe)}::jsonb)`.execute(
            tx,
          );
        });
      },
    }),
  };
}
