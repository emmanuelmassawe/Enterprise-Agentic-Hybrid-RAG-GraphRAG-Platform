import { sql } from "kysely";
import type { TenantDb } from "./tenant.js";

/** Call only inside the matching tenant-pinned transaction. No provisioning,
 * role changes, arbitrary UUID casts, or cross-tenant identity fallback.
 * Duplicate/colliding mappings fail closed, including internal/external matches.
 */
export async function resolveTenantUser(
  tx: TenantDb,
  tenantId: string,
  subject: string,
): Promise<string | null> {
  const rows = await sql<{ id: string }>`
    select id from users where tenant_id = ${tenantId}
      and (id::text = ${subject} or external_user_id = ${subject}) limit 2
  `.execute(tx);
  return rows.rows.length === 1 ? rows.rows[0]!.id : null;
}
